import { expect, test } from "bun:test";
import { randomInt, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CreateBucketCommand,
  ListBucketsCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { CelldFleetOperator, fleetHostConfig } from "./fleet";
import { FleetStore } from "./fleet-store";
import { currentPublication, materializeHost, publicationId, retainFleetRelease, validateFleetReceipt, WorkerdFleetPublisher } from "./fleet-workerd";
import { stopFleetOrphans, WorkerdFleetNode } from "./fleet-node";
import {
  fleetBinding,
  readFleetRegistry,
  type FleetPointer,
} from "../../cloudflare/native-worker/fleet-contract";
import { prepareCelldConfig } from "../prepare-celld";

test("fleet startup refuses incomplete, incompatible and truncated migration receipts", () => {
  const verified = { version: 1, state: "verified", worker: "canvas", fleet: true, apps: 0,
    source: "a".repeat(64), results: [{ cells: 1, facets: 0, kv: 2, blobs: 1, rows: 0, alarms: 0 }] };
  expect(validateFleetReceipt(verified)).toEqual({ worker: "canvas", apps: 0 });
  for (const change of [{ state: "importing" }, { fleet: false }, { apps: 1 }, { results: [{}] }, { source: "" }])
    expect(() => validateFleetReceipt({ ...verified, ...change })).toThrow("Incomplete migration");
});

test("fleet operator authenticates requests before parsing deployments", async () => {
  const operator = new CelldFleetOperator({
    bucket: "s3://fixture",
    config: "/unused",
    token: "fleet-fixture-token-with-32-characters",
  });
  expect(
    (
      await operator.fetch(
        new Request("https://operator.invalid/deploy", {
          method: "POST",
          body: "invalid JSON",
        }),
      )
    ).status,
  ).toBe(401);
});

test("fleet configuration keeps host bindings and rejects conflicting app identities", () => {
  const app = "11111111-1111-4111-8111-111111111111";
  const script = `art-app-${app.replaceAll("-", "")}`;
  const registry = readFleetRegistry({
    schema_version: 1,
    apps: [
      {
        app,
        revision: "a".repeat(64),
        pointer: {
          script_name: script,
          version: "b".repeat(16),
          prefix: `deploy/${script}/${"b".repeat(16)}`,
          rollout: { percent: 100 },
        },
        crons: ["0 * * * *"],
        queues: [],
      },
    ],
  });
  const config = fleetHostConfig(
    {
      name: "canvas",
      main: "worker.js",
      services: [{ binding: "EXISTING", service: "existing" }],
      vars: { HOST_ONLY: "host" },
    },
    registry,
    "publication",
  );
  expect(config.services?.map((item) => item.binding)).toEqual([
    "EXISTING",
    fleetBinding(app),
    `${fleetBinding(app)}_SCHEDULE`,
  ]);
  expect(config.triggers?.crons).toEqual(["0 * * * *"]);
  expect(config.vars?.HOST_ONLY).toBe("host");
  expect(() =>
    fleetHostConfig(
      {
        name: "canvas",
        main: "worker.js",
        services: [{ binding: fleetBinding(app), service: "forged" }],
      },
      registry,
      "publication",
    ),
  ).toThrow("conflicts");
  expect(() =>
    readFleetRegistry({
      ...registry,
      apps: [...registry.apps, registry.apps[0]],
    }),
  ).toThrow("Invalid native fleet app");
});

function reservePort() {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const port = listener.port;
  listener.stop(true);
  return port;
}

// The cluster takes a contiguous range, not just one port. In particular the
// next ephemeral port on macOS can be the other node's peer or HTTP listener.
function reserveAppPorts(index: number) {
  const start = 20000 + index * 5000;
  for (let attempt = 0; attempt < 25; attempt++) {
    const base = randomInt(start, start + 4998);
    const listeners = [];
    try {
      for (const port of [base, base + 1]) {
        listeners.push(Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }));
      }
      return base;
    } catch { /* Pick another free range. */ }
    finally { for (const socket of listeners) socket.stop(true); }
  }
  throw new Error("No free private app port pair");
}

const runtime = process.env.NATIVE_FLEET_RUNTIME === "workerd" ? "workerd" : "celld";
const workerd = runtime === "workerd";
test.skipIf(process.env.NATIVE_WORKER_FLEET !== "1")(
  `native apps run on two ${runtime} fleet nodes while host, storage, queues, secrets and revisions survive updates`,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "artifacts-native-fleet-"));
    const binary = workerd ? process.env.WORKERD_BIN! : process.env.CELLD_BIN!;
    const endpoint =
      process.env.FLEET_TEST_S3_ENDPOINT ?? "http://127.0.0.1:5117";
    const bucket = `artifacts-native-test-${randomUUID().slice(0, 8)}`;
    const region = "us-east-1";
    const credentials = {
      accessKeyId: "artifacts-fixture",
      secretAccessKey: "artifacts-fixture-secret",
    };
    const client = new S3Client({
      endpoint,
      region,
      credentials,
      forcePathStyle: true,
    });
    const environment = {
      AWS_ACCESS_KEY_ID: credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      AWS_SESSION_TOKEN: "",
      AWS_REGION: region,
      S3_ENDPOINT: endpoint,
    };
    const store = new FleetStore(client, `s3://${bucket}`);
    const nodePorts = [reservePort(), reservePort()];
    const nodes = nodePorts.map((port) => `http://127.0.0.1:${port}`);
    const controlPorts = nodePorts.map(() => reservePort());
    const controls = controlPorts.map(port => `http://127.0.0.1:${port}`);
    const operatorPort = reservePort();
    const operatorToken = "fleet-fixture-token-with-32-characters";
    const configPath = join(directory, "wrangler.jsonc");
    const children: ReturnType<typeof Bun.spawn>[] = [];
    let logs = "";
    let operator: CelldFleetOperator | undefined;
    try {
      // A newly started fixture container can accept TCP before S3 is ready.
      const fixtureDeadline = Date.now() + 30_000;
      while (true) {
        try {
          await client.send(new ListBucketsCommand({}));
          break;
        } catch (error) {
          if (Date.now() >= fixtureDeadline) throw error;
          await Bun.sleep(250);
        }
      }
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
      const config = await prepareCelldConfig(
        resolve(import.meta.dir, "../../wrangler.jsonc"),
        configPath,
        {
          main: resolve(import.meta.dir, "../../dist/worker-app/worker.js"),
          assets: resolve(import.meta.dir, "../../dist/cloudflare/assets"),
        },
      );
      config.vars = {
        ...(config.vars as object),
        NATIVE_CELLD_TRUSTED_APPS: "true",
        NATIVE_CELLD_FLEET_OPERATOR_URL: `http://127.0.0.1:${operatorPort}/`,
        NATIVE_CELLD_FLEET_OPERATOR_TOKEN: operatorToken,
        HOST_ONLY_SECRET: "host-fixture-secret",
      };
      await writeFile(configPath, JSON.stringify(config));
      function startNode(index: number) {
        const port = nodePorts[index]!;
        const peerPort = reservePort();
        const child = Bun.spawn(
          workerd ? [process.execPath, resolve(import.meta.dir, "fleet.ts"), "--workerd-node"] : [
            binary,
            "--bucket",
            `s3://${bucket}`,
            "--endpoint",
            endpoint,
            "--region",
            region,
            "--listen",
            `127.0.0.1:${port}`,
            "--internal-listen",
            `127.0.0.1:${peerPort}`,
            "--advertise",
            `127.0.0.1:${peerPort}`,
          ],
          {
            cwd: directory,
            env: {
              ...process.env,
              ...environment,
              ...(workerd ? {
                NATIVE_FLEET_RUNTIME: "workerd",
                NATIVE_CELLD_FLEET_OPERATOR_TOKEN: operatorToken,
                NATIVE_CELLD_FLEET_NODE_PORT: String(port),
                WORKERD_ADMIN_PORT: String(controlPorts[index]),
                WORKERD_APP_PORT_BASE: String(reserveAppPorts(index)),
                WORKERD_CLUSTER_ADDR: `127.0.0.1:${peerPort}`,
                WORKERD_CLUSTER_BUCKET: `s3://${bucket}`,
                WORKERD_CLUSTER_KEY: "ac".repeat(32),
                WORKERD_BIN: binary,
                WORKERD_NODE_ROOT: join(directory, `node-${index}`),
                AWS_ENDPOINT_URL_S3: endpoint,
              } : {}),
              CELLD_NODE: `fixture-${index}-${randomUUID()}`,
              CELLD_WATCH: join(directory, `node-${index}`),
              // Keep one node slower than Bun's default HTTP idle timeout.
              CELLD_DEPLOY_POLL_S: index === 1 ? "15" : "1",
              CELLD_READY_FLEET_GATE_MS: "0",
              CELLD_IDLE_EVICT_S: "60",
              RUST_LOG: "warn",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        children.push(child);
        for (const stream of [child.stdout, child.stderr])
          if (stream && typeof stream !== "number")
            void (async () => {
              for await (const chunk of stream)
                logs = (logs + new TextDecoder().decode(chunk)).slice(-100_000);
            })();
        return child;
      }
      if (!workerd) for (const index of nodePorts.keys()) startNode(index);
      operator = new CelldFleetOperator({
        bucket: `s3://${bucket}`,
        config: configPath,
        token: operatorToken,
        binary,
        endpoint,
        region,
        client,
        environment,
        nodes: workerd ? controls : nodes, runtime,
        readinessTimeoutMs: workerd ? 110_000 : 45_000,
      });
      await operator.start();
      operator.serve({ port: operatorPort });
      await operator.publishHost(!workerd);
      if (workerd) {
        for (const index of nodePorts.keys()) startNode(index);
        for (const [index, url] of controls.entries()) {
          const deadline = Date.now() + 45_000;
          let ready = false;
          while (!ready && Date.now() < deadline && children[index]!.exitCode === null) {
            try {
              const response = await fetch(url + "/ready", { headers: { authorization: `Bearer ${operatorToken}` }, signal: AbortSignal.timeout(1000) });
              ready = response.ok;
              await response.body?.cancel();
            } catch { /* Node is starting. */ }
            if (!ready) await Bun.sleep(150);
          }
          expect(ready, logs).toBe(true);
          expect((await fetch(url + "/ready")).status).toBe(401);
        }
      }
      const galleryBundle = await readFile(
        resolve(import.meta.dir, "../../dist/cloudflare/assets/gallery.js"),
        "utf8",
      );
      for (const node of nodes) {
        expect((await fetch(`${node}/health`)).status, logs).toBe(200);
        const gallery = await fetch(`${node}/`);
        expect(gallery.status, logs).toBe(200);
        expect(await gallery.text()).toContain('src="/gallery.js"');
        const bundle = await fetch(`${node}/gallery.js`);
        expect(bundle.status, logs).toBe(200);
        expect(bundle.headers.get("content-type")).toContain("javascript");
        expect(await bundle.text(), logs).toBe(galleryBundle);
      }
      if (workerd) expect((await currentPublication(store))?.value.host).toMatch(/^[a-f0-9]{64}$/);
      else expect((await store.json<FleetPointer>("deploy/current.json"))?.value.script_name).toBe("canvas");
      const source = (
        await readFile(
          resolve(import.meta.dir, "../../examples/native-worker/worker.ts"),
          "utf8",
        )
      ).replace(
        "    const counter =",
        '    if (url.pathname === "/inspect") return Response.json({ url: request.url, headers: Object.fromEntries(request.headers), bindings: Object.keys(env).sort() });\n    const counter =',
      );
      const manifest = JSON.parse(
        await readFile(
          resolve(import.meta.dir, "../../examples/native-worker/app.json"),
          "utf8",
        ),
      );
      manifest.triggers.crons = ["* * * * *"];
      async function tool(
        name: string,
        args: Record<string, unknown>,
        index = 0,
        library = "private",
      ) {
        const response = await fetch(
          `${nodes[index]}/api/tools?workspace=test&library=${library}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name, arguments: args }),
          },
        );
        const result = (await response.json()) as {
          isError?: boolean;
          structuredContent?: Record<string, any>;
          content?: { text: string }[];
        };
        const payload =
          result.structuredContent ??
          JSON.parse(result.content?.[0]?.text ?? "{}");
        return { result, payload };
      }
      const invoke = (path = "/", index = 0, init?: RequestInit) =>
        fetch(`${nodes[index]}/apps/fixture${path}?workspace=test`, init);
      const missing = await tool("app_write", {
        name: "fixture",
        source,
        manifest,
        provider: "celld-fleet",
        expected_revision: null,
      });
      expect(missing.result.isError, JSON.stringify(missing)).toBe(true);
      expect(missing.payload.error).toContain("Missing declared app secret");
      const saved = await tool("app_secrets", {
        name: "fixture",
        secrets: { API_TOKEN: "app-fixture-secret" },
      });
      expect(saved.result.isError, JSON.stringify(saved)).not.toBe(true);
      expect(await (await invoke()).json(), logs).toMatchObject({
        count: 1,
        visits: 1,
        hasToken: true,
      });
      expect(await (await invoke("/rpc", 1)).json(), logs).toMatchObject({
        count: 2,
        visits: 2,
      });
      const inspection = (await (
        await invoke("/inspect", 1, {
          headers: {
            authorization: "Bearer forged",
            cookie: "management=private",
            "x-artifacts-gateway-token": "forged",
            "x-artifacts-target-url": "https://forged.invalid",
          },
        })
      ).json()) as any;
      expect(inspection.url).toBe(`${nodes[1]}/inspect`);
      expect(inspection.bindings).toEqual([
        "API_TOKEN",
        "CACHE",
        "COUNTERS",
        "DB",
        "FILES",
        "GREETING",
        "JOBS",
      ]);
      for (const name of [
        "authorization",
        "cookie",
        "x-artifacts-gateway-token",
        "x-artifacts-target-url",
        "x-artifacts-app-selection",
      ])
        expect(inspection.headers[name]).toBeUndefined();
      expect(await (await invoke("/stream", 1, { method: "POST", body: "streamed" })).text()).toBe("streamed");
      expect(await (await invoke("/queue")).text()).toBe("queued");
      const queueDeadline = Date.now() + 15_000;
      let queued: any;
      do {
        queued = await (await invoke("/events", 1)).json();
        if (queued.queued) break;
        await Bun.sleep(100);
      } while (Date.now() < queueDeadline);
      expect(queued.queued?.bodies, logs).toEqual([{ message: "from fetch" }]);
      const cronDeadline = Date.now() + 70_000;
      let scheduled: any;
      do {
        scheduled = await (await invoke("/events", 1)).json();
        if (scheduled.scheduled) break;
        await Bun.sleep(500);
      } while (Date.now() < cronDeadline);
      expect(scheduled.scheduled, logs).toMatchObject({
        cron: "* * * * *",
        time: expect.any(Number),
      });
      const read = (await tool("app_read", { name: "fixture" })).payload;
      expect(JSON.stringify(read)).not.toContain("app-fixture-secret");
      expect(JSON.stringify(read)).not.toContain(operatorToken);
      const update = await tool(
        "app_write",
        {
          name: "fixture",
          source: source.replace(
            "greeting: env.GREETING",
            'greeting: "updated"',
          ),
          manifest,
          expected_revision: read.revision_token,
        },
        1,
      );
      expect(update.result.isError, JSON.stringify(update)).not.toBe(true);
      expect(await (await invoke()).json(), logs).toMatchObject({
        greeting: "updated",
        count: 3,
        visits: 3,
      });
      if (workerd) expect((await currentPublication(store))?.value.host).toMatch(/^[a-f0-9]{64}$/);
      else expect((await store.json<FleetPointer>("deploy/current.json"))?.value.script_name).toBe("canvas");
      await operator.publishHost();
      expect(await (await invoke("/rpc", 1)).json(), logs).toMatchObject({
        count: 4,
        visits: 4,
      });
      const active = (await tool("app_read", { name: "fixture" })).payload;
      const invalid = await tool("app_write", {
        name: "fixture",
        source: "export default { fetch( {",
        manifest,
        expected_revision: active.revision_token,
      });
      expect(invalid.result.isError, JSON.stringify(invalid)).toBe(true);
      expect(
        (await tool("app_read", { name: "fixture" })).payload.active_revision,
      ).toBe(active.active_revision);
      const team = await tool(
        "app_write",
        {
          name: "fixture",
          source,
          manifest: {
            ...manifest,
            secrets: [],
            triggers: { ...manifest.triggers, crons: [] },
          },
          provider: "celld-fleet",
          expected_revision: null,
        },
        1,
        "team",
      );
      expect(team.result.isError, JSON.stringify(team)).not.toBe(true);
      expect(
        await (
          await fetch(`${nodes[0]}/apps/fixture/?workspace=test&library=team`)
        ).json(),
      ).toMatchObject({ count: 1, visits: 1, hasToken: false });
      expect(await (await invoke("/rpc")).json()).toMatchObject({
        count: 5,
        visits: 5,
        hasToken: true,
      });
      const oldNode = children[0]!;
      oldNode.kill("SIGTERM");
      await oldNode.exited;
      startNode(0);
      const restartDeadline = Date.now() + 30_000;
      let ready = false;
      do {
        try {
          ready = (
            await fetch(`${nodes[0]}/health`, {
              signal: AbortSignal.timeout(1000),
            })
          ).ok;
        } catch {}
        if (!ready) await Bun.sleep(100);
      } while (!ready && Date.now() < restartDeadline);
      expect(ready, logs).toBe(true);
      expect(await (await invoke("/rpc")).json(), logs).toMatchObject({
        count: 6,
        visits: 6,
      });
      await operator.close();
      operator = new CelldFleetOperator({
        bucket: `s3://${bucket}`,
        config: configPath,
        token: operatorToken,
        binary,
        endpoint,
        region,
        client,
        environment,
        nodes: workerd ? controls : nodes, runtime,
        readinessTimeoutMs: workerd ? 110_000 : 45_000,
      });
      await operator.start();
      operator.serve({ port: operatorPort });
      await operator.publishHost();
      expect(await (await invoke("/storage", 1)).json()).toMatchObject({
        cached: "6",
        file: "6",
        visits: 6,
      });
    } catch (error) {
      if (workerd) console.error(logs.slice(-6000));
      if (error instanceof Error && error.cause) console.error(error.cause);
      throw error;
    } finally {
      await operator?.close();
      for (const child of children)
        if (child.exitCode === null) child.kill("SIGTERM");
      await Promise.all(
        children.map(async (child) => {
          const stopped = await Promise.race([
            child.exited.then(() => true),
            Bun.sleep(45_000).then(() => false),
          ]);
          if (!stopped) {
            child.kill("SIGKILL");
            await child.exited;
          }
        }),
      );
      client.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  },
  300_000,
);

test("a reused PID cannot make a fleet node signal another process", async () => {
  const root = await mkdtemp(join(tmpdir(), "artifacts-workerd-pid-"));
  try {
    const children = join(root, "children");
    await mkdir(children);
    await writeFile(join(children, "host.pid"), String(process.pid));
    await writeFile(join(children, "host.json"), JSON.stringify([
      "workerd", "serve", "--experimental", "--cluster-addr", "127.0.0.1:7100",
      join(root, "releases", "a".repeat(64), "workerd.capnp"),
    ]));
    await expect(stopFleetOrphans(root)).rejects.toThrow("Refusing to signal");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.skipIf(!workerd || process.env.NATIVE_WORKER_FLEET !== "1")(
  "workerd host remains reachable to repair failed app adoption and keeps two releases",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "artifacts-fleet-recovery-"));
    const endpoint = process.env.FLEET_TEST_S3_ENDPOINT ?? "http://127.0.0.1:5117";
    const bucket = "artifacts-recovery-" + randomUUID().slice(0, 8);
    const token = "fleet-recovery-fixture-token-with-32-characters";
    const credentials = { accessKeyId: "artifacts-fixture", secretAccessKey: "artifacts-fixture-secret" };
    const client = new S3Client({ endpoint, region: "us-east-1", credentials, forcePathStyle: true });
    const store = new FleetStore(client, "s3://" + bucket);
    const adminPort = reservePort(), port = reservePort();
    const node = new WorkerdFleetNode({
      root, store, token, bucket: "s3://" + bucket, port, adminPort,
      host: "127.0.0.1", clusterAddress: "127.0.0.1:" + reservePort(), appPortBase: reserveAppPorts(0),
      binary: process.env.WORKERD_BIN, onExit() {},
      environment: {
        AWS_ACCESS_KEY_ID: credentials.accessKeyId, AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
        AWS_REGION: "us-east-1", AWS_ENDPOINT_URL_S3: endpoint, WORKERD_CLUSTER_KEY: "ab".repeat(32),
      },
    });
    try {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
      const main = join(root, "host.js");
      const app = randomUUID(), revision = "a".repeat(64);
      await writeFile(main, `export default { fetch(request, env) {
        if (new URL(request.url).pathname !== "/invoke") return new Response("healthy");
        return env.ARTIFACTS_NATIVE_ROUTER.fetch(new Request("http://native-router.invalid/apps/${app}", {
          headers: { authorization: "Bearer " + env.NATIVE_CELLD_FLEET_OPERATOR_TOKEN,
            "x-artifacts-target-url": "https://example.invalid/", "x-artifacts-fleet-revision": "${revision}" }
        }));
      } };`);
      const config = { main, name: "fixture", vars: { DEFAULT_WORKSPACE: "original", release: "1" } };
      const publisher = new WorkerdFleetPublisher(store, config, token);
      await publisher.publishHost(false, [{
        app, secrets: {}, resources: {},
        revision: {
          id: revision, source: "fixture", created_at: new Date().toISOString(),
          code: 'export default {fetch() {return new Response("served")}};',
          manifest: { main: "app.js", compatibility_date: "2026-09-06", compatibility_flags: [], vars: {},
            bindings: {}, secrets: [], triggers: { crons: [], queues: [] } },
        },
      }]);
      const first = (await currentPublication(store))!.value;
      config.vars.DEFAULT_WORKSPACE = "changed";
      await expect(publisher.publishHost(false)).rejects.toThrow();
      expect((await currentPublication(store))!.value.host).toBe(first.host);
      config.vars.DEFAULT_WORKSPACE = "original";
      const releases = join(root, "releases");
      const code = (id: string) => join(releases, id, "code", "host.js");
      for (const release of ["1", "2", "3"]) {
        config.vars.release = release;
        await publisher.publishHost(false);
        const { host } = (await currentPublication(store))!.value;
        await materializeHost(store, host, join(releases, host));
        await retainFleetRelease(releases, host);
      }
      const ids = (await readdir(releases)).filter(name => /^[a-f0-9]{64}$/.test(name));
      expect(ids).toHaveLength(2);
      expect(ids).not.toContain(first.host);
      expect((await stat(code(ids[0]!))).ino).toBe((await stat(code(ids[1]!))).ino);

      const good = (await currentPublication(store))!.value;
      // Same revision, different deployment blob, e.g. a secret-only change.
      const damaged = { ...good, apps: [{ ...good.apps[0]!, digest: "0".repeat(64) }] };
      const publish = async (candidate: typeof good) => {
        await store.put("artifacts-workerd/current.json", candidate);
        return publicationId(candidate);
      };
      const headers = { authorization: "Bearer " + token };
      const url = `http://127.0.0.1:${adminPort}`;
      const ready = async () => {
        const response = await fetch(url + "/ready", { headers });
        expect(response.status).toBe(200);
        return await response.json() as {publication: string | null; degradedApps: string[]};
      };
      const adopt = async (candidate: typeof good) => {
        const response = await fetch(url + "/adopt", { method: "POST", headers, body: await publish(candidate) });
        await response.body?.cancel();
        return response.status;
      };
      const invoke = () => fetch(`http://127.0.0.1:${port}/invoke`);
      await publish(damaged);
      await node.start();
      expect(await ready()).toMatchObject({ publication: null, degradedApps: [app] });
      expect((await invoke()).status).toBe(503);
      expect(await adopt(good)).toBe(200);
      expect(await (await invoke()).text()).toBe("served");
      expect(await adopt(damaged)).toBe(503);
      expect(await ready()).toMatchObject({ publication: null, degradedApps: [app] });
      expect((await invoke()).status).toBe(503);
      expect(await adopt(good)).toBe(200);
      expect(await ready()).toMatchObject({ publication: publicationId(good), degradedApps: [] });
      expect(await (await invoke()).text()).toBe("served");
    } finally {
      await node.close();
      client.destroy();
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000,
);
