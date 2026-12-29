import { Database } from "bun:sqlite";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isIPv4 } from "node:net";
import { S3Client } from "@aws-sdk/client-s3";
import { writeWorkerdConfig } from "../../src/local/workerd-config";
import { ensureWorkerdRuntime } from "../../src/local/workerd-runtime";
import { workerdConfig, workerdRoutingAdapter } from "./operator";
import { FleetStore } from "./fleet-store";
import { authorized, currentPublication, loadDeployment, materializeHost, publicationId, requireFleetMigrationComplete, retainFleetRelease, workerdBucket, type Publication } from "./fleet-workerd";
import { fleetRouter } from "./fleet-router";

type Options = {
  root: string;
  store: FleetStore;
  bucket: string;
  token: string;
  clusterAddress: string;
  adminPort: number;
  appPortBase: number;
  port: number;
  host: string;
  binary?: string;
  environment?: NodeJS.ProcessEnv;
  onExit: () => void;
};
type Running = {
  digest: string; revision?: string; port: number; child: ReturnType<typeof Bun.spawn>;
  pidFile: string;
};

function port(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error("Invalid workerd node port");
  return value;
}

function reservePort() {
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = socket.port;
  socket.stop(true);
  return port;
}

async function stop(running: Running) {
  if (running.child.exitCode === null) {
    running.child.kill("SIGTERM");
    const timeout = setTimeout(() => running.child.kill("SIGKILL"), 45_000);
    try { await running.child.exited; } finally { clearTimeout(timeout); }
  }
  await rm(running.pidFile, { force: true });
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}

// A previous node may have crashed before readiness. Its children retain the
// cluster leases. Never signal a PID reused by an unrelated process.
export async function stopFleetOrphans(root: string) {
  const directory = join(root, "children");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await Promise.all((await readdir(directory)).filter(name => name.endsWith(".pid")).map(async name => {
    const key = name.slice(0, -4);
    const pidFile = join(directory, name);
    const pid = Number(await readFile(pidFile, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 1 || (key !== "host" && !/^[a-f0-9-]{36}$/.test(key)))
      throw new Error("Invalid workerd child identity");
    if (alive(pid)) {
      const args: string[] = JSON.parse(await readFile(join(directory, key + ".json"), "utf8"));
      const config = args.at(-1) ?? "";
      const expected = key === "host"
        ? config.startsWith(join(root, "releases") + "/") && /^[0-9a-f]{64}\/workerd\.capnp$/.test(config.slice(join(root, "releases").length + 1))
        : config === join(root, key, "wrangler.json");
      if (!expected || args[1] !== "serve" || args[2] !== "--experimental")
        throw new Error("Invalid workerd launch record");
      let matches: boolean;
      if (process.platform === "linux") {
        matches = await readFile(`/proc/${pid}/cmdline`, "utf8") === args.join("\0") + "\0";
      } else {
        const ps = Bun.spawn(["/bin/ps", "-ww", "-p", String(pid), "-o", "command="], { stdout: "pipe", stderr: "ignore" });
        const command = (await new Response(ps.stdout).text()).trim();
        matches = await ps.exited === 0 && command === args.join(" ");
      }
      if (!matches) throw new Error("Workerd PID no longer identifies this node. Refusing to signal it.");
      process.kill(pid, "SIGTERM");
      const deadline = Date.now() + 45_000;
      while (alive(pid) && Date.now() < deadline) await Bun.sleep(100);
      if (alive(pid)) throw new Error("Previous workerd child did not stop");
    }
    await rm(pidFile, { force: true });
  }));
}

async function save(path: string, data: string) {
  try {
    if (await readFile(path, "utf8") === data) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await writeFile(path, data, { mode: 0o600 });
}

/**
 * A native deployment must not restart the host while the controller is
 * awaiting the operator. Run each app in its own cluster on the same nodes.
 * No app can reach another app's cluster or the host via a service binding.
 */
export class WorkerdFleetNode {
  private control?: ReturnType<typeof Bun.serve>;
  private router?: ReturnType<typeof fleetRouter>;
  private host?: Running;
  private readonly apps = new Map<string, Running>();
  private readonly root: string;
  private readonly address: string;
  private readonly peerPort: number;
  private binary = "";
  private lock?: Database;
  private active = "";
  private readonly degraded = new Set<string>();
  private closing = false;
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly options: Options) {
    this.root = resolve(options.root);
    const parts = options.clusterAddress.split(":");
    if (parts.length !== 2 || !isIPv4(parts[0]!) || parts[0] === "0.0.0.0")
      throw new Error("WORKERD_CLUSTER_ADDR must be a reachable private IPv4 address and port");
    this.address = parts[0]!;
    this.peerPort = port(Number(parts[1]));
    port(options.adminPort); port(options.appPortBase); port(options.port);
    if (options.token.length < 32) throw new Error("Missing workerd fleet token");
  }

  async start() {
    if (this.lock || this.closing) throw new Error("Workerd fleet node already started or stopped");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const lock = new Database(join(this.root, "node.sqlite"));
    try {
      lock.exec("create table if not exists identity (id integer primary key, bucket text); begin exclusive");
      const prior = lock.query<{bucket: string}, []>("select bucket from identity where id=1").get();
      if (prior && prior.bucket !== this.options.bucket) throw new Error("This node directory belongs to another fleet");
      if (!prior) {
        lock.query("insert into identity values(1,?)").run(this.options.bucket);
        lock.exec("commit; begin exclusive");
      }
      this.lock = lock;
    } catch (error) { lock.close(); throw error; }
    await stopFleetOrphans(this.root);
    this.binary = this.options.binary ?? await ensureWorkerdRuntime({ dataRoot: this.root });
    await this.adopt();
    this.control = Bun.serve({
      hostname: this.address, port: this.options.adminPort, idleTimeout: 240, maxRequestBodySize: 1024,
      fetch: async request => {
        if (!authorized(request.headers.get("authorization"), this.options.token))
          return new Response("Unauthorized", { status: 401 });
        const path = new URL(request.url).pathname;
        if (request.method === "POST" && path === "/adopt") {
          try {
            const expected = await request.text();
            if (!/^[a-f0-9]{64}$/.test(expected)) return new Response("Invalid publication", { status: 400 });
            await this.adopt(expected, request.headers.get("x-artifacts-rollout") === "host");
          } catch (error) {
            console.error("Node adoption failed", error instanceof Error ? error.name : "unknown");
            return new Response("Node adoption failed", { status: 503 });
          }
        } else if (request.method !== "GET" || path !== "/ready") return new Response("Not found", { status: 404 });
        // Ingress must still reach the controller to repair a broken app.
        const healthy = !this.closing && this.host?.child.exitCode === null;
        const ready = healthy && (request.method === "GET" || !!this.active);
        return Response.json({ publication: this.active || null, degradedApps: [...this.degraded] }, { status: ready ? 200 : 503 });
      },
    });
  }

  private adopt(expected?: string, rollHost = false) {
    const action = this.pending.catch(() => {}).then(async () => {
      if (this.closing) throw new Error("Node is stopping");
      await requireFleetMigrationComplete(this.options.store);
      const current = await currentPublication(this.options.store);
      if (!current) throw new Error("Publish a workerd host before starting a node");
      const id = publicationId(current.value);
      if (expected && expected !== id) throw new Error("Publication changed during rollout");
      // The host controller is awaiting the result of its deployment call.
      // Never stop it because a previous host release is still pending.
      if (expected && !rollHost && this.host?.digest !== current.value.host)
        throw new Error("Finish the host rollout before deploying apps");
      this.active = "";
      const { host, apps } = current.value;
      // New apps do not alter existing assignments. Warm them before making a
      // newly started host available so recovered controllers can route at once.
      for (const [slot, app] of apps.entries()) {
        if (this.closing) throw new Error("Node is stopping");
        this.degraded.add(app.app);
        try {
          if (this.apps.get(app.app)?.digest !== app.digest) await this.activateApp(app, slot);
          this.degraded.delete(app.app);
        }
        catch {
          // An invalid app must never prevent access to the controller for repair.
          console.error(`Native app ${app.app} requires deployment reconciliation`);
        }
      }
      if (this.host?.digest !== host) {
        await this.activateHost(host);
        await retainFleetRelease(join(this.root, "releases"), host);
      }
      if (this.degraded.size) {
        if (expected) throw new Error("Incomplete app deployment");
      } else this.active = id;
    });
    this.pending = action;
    return action;
  }

  private async launch(project: string, config: string, digest: string, http: number, peer: number, app?: string) {
    if (this.closing) throw new Error("Node is stopping");
    const peerAddr = `${this.address}:${port(peer)}`;
    const args = [this.binary, "serve", "--experimental", "--cluster-addr", peerAddr];
    if (app) args.push("--data-dir", join(this.root, app, "data"), "-s", `http=127.0.0.1:${http}`);
    args.push(config);
    const record = join(this.root, "children", app ?? "host");
    const pidFile = record + ".pid";
    await save(record + ".json", JSON.stringify(args));
    // The child records its PID before exec so it remains recoverable even
    // when the supervisor dies between spawn and its first readiness probe.
    const child = Bun.spawn(["/bin/sh", "-c", 'set -e; umask 077; printf "%s" "$$" > "$1"; shift; exec "$@"', "workerd-node", pidFile, ...args], {
      cwd: project, stdin: "ignore", stdout: "inherit", stderr: "inherit",
      env: { ...process.env, ...this.options.environment, WORKERD_CLUSTER_BUCKET: workerdBucket(this.options.bucket, app) },
    });
    const running = { child, digest, port: http, pidFile };
    const deadline = Date.now() + 40_000;
    const hostname = app || this.options.host === "0.0.0.0" ? "127.0.0.1" : this.options.host;
    const path = app ? "/.well-known/artifacts/ready" : "/health";
    while (!this.closing && child.exitCode === null && Date.now() < deadline) {
      try {
        const ready = await fetch(`http://${peerAddr}/ready`, { signal: AbortSignal.timeout(1000), redirect: "manual" });
        await ready.body?.cancel();
        if (ready.ok) {
          const health = await fetch(`http://${hostname}:${http}${path}`, { signal: AbortSignal.timeout(1000), redirect: "manual" });
          await health.body?.cancel();
          if (health.ok && child.exitCode === null) return running;
        }
      } catch { /* Still starting. */ }
      await Bun.sleep(150);
    }
    await stop(running);
    console.error(`Workerd ${app ?? "host"} failed readiness on ${peerAddr} (exit ${child.exitCode ?? "unknown"})`);
    throw new Error("Workerd fleet worker failed to become ready");
  }

  private async activateApp(app: Publication["apps"][number], slot: number) {
    const deployment = await loadDeployment(this.options.store, app);
    const project = join(this.root, app.app);
    await mkdir(join(project, "code"), { recursive: true, mode: 0o700 });
    const config = workerdConfig(deployment);
    const manifest = join(project, "wrangler.json");
    await save(join(project, "code", "app.js"), deployment.revision.code);
    await save(join(project, "code", "worker.js"), workerdRoutingAdapter);
    await save(manifest, JSON.stringify({
      ...config, main: "code/worker.js", vars: { ...config.vars, ...deployment.secrets },
    }));
    const old = this.apps.get(app.app);
    if (old) { this.apps.delete(app.app); await stop(old); }
    const running = await this.launch(project, manifest, app.digest, reservePort(), this.options.appPortBase + slot, app.app);
    this.apps.set(app.app, { ...running, revision: app.revision });
    void running.child.exited.then(() => {
      if (this.apps.get(app.app)?.child === running.child && !this.closing) {
        this.apps.delete(app.app);
        this.active = "";
        this.degraded.add(app.app);
        console.error(`Native app ${app.app} exited and requires deployment reconciliation`);
      }
    });
  }

  private async activateHost(digest: string) {
    const project = join(this.root, "releases", digest);
    const config = await materializeHost(this.options.store, digest, project);
    if (config.vars?.NATIVE_WORKERD_FLEET_OPERATOR_TOKEN !== this.options.token)
      throw new Error("Publication and node operator credentials differ");
    const endpoint = config.vars.NATIVE_WORKERD_FLEET_OPERATOR_URL;
    const operator = endpoint ? new URL(endpoint) : undefined;
    if (operator && (operator.username || operator.password || operator.hash || operator.search ||
        !(operator.protocol === "https:" || operator.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(operator.hostname))))
      throw new Error("Use HTTPS or loopback for the fleet operator");
    const router = fleetRouter(this.options.token, operator, (id, revision) => {
      const app = this.apps.get(id);
      return !this.degraded.has(id) && app?.revision === revision ? app.port : undefined;
    });
    await new Promise<void>((resolve, reject) => {
      router.once("error", reject);
      router.listen(0, "127.0.0.1", () => { router.off("error", reject); resolve(); });
    });
    const address = router.address();
    if (!address || typeof address === "string") throw new Error("Router failed to bind");
    try {
      const file = await writeWorkerdConfig({
        config, project, dataDir: join(this.root, "host"), cluster: true,
        port: this.options.port, host: this.options.host, fleetRouterOrigin: `http://127.0.0.1:${address.port}`,
      });
      const old = this.host;
      if (old) { this.host = undefined; await stop(old); }
      const running = await this.launch(project, file, digest, this.options.port, this.peerPort);
      this.router?.close();
      this.router = router;
      this.host = running;
      void running.child.exited.then(() => {
        if (this.host === running && !this.closing) this.options.onExit();
      });
    } catch (error) { router.close(); throw error; }
  }

  async close() {
    this.closing = true;
    await this.control?.stop(true);
    await this.pending.catch(() => {});
    if (this.host) await stop(this.host);
    this.router?.close();
    await Promise.all([...this.apps.values()].map(stop));
    this.lock?.close();
  }
}

export async function runFleetNode(token: string) {
  const bucket = process.env.WORKERD_CLUSTER_BUCKET ?? "";
  const endpoint = process.env.AWS_ENDPOINT_URL_S3 || process.env.AWS_ENDPOINT_URL;
  const client = new S3Client({ region: process.env.AWS_REGION ?? "us-east-1", endpoint, forcePathStyle: !!endpoint });
  const node = new WorkerdFleetNode({
    store: new FleetStore(client, bucket), bucket, token,
    root: process.env.WORKERD_NODE_ROOT ?? "/state", binary: process.env.WORKERD_BIN,
    host: process.env.WORKERD_HTTP_HOST ?? "127.0.0.1", port: Number(process.env.NATIVE_WORKERD_FLEET_NODE_PORT ?? 4786),
    clusterAddress: process.env.WORKERD_CLUSTER_ADDR ?? "", adminPort: Number(process.env.WORKERD_ADMIN_PORT ?? 4793),
    appPortBase: Number(process.env.WORKERD_APP_PORT_BASE ?? 7100),
    onExit: () => void stop(1),
  });
  let stopping = false;
  async function stop(code: number) {
    if (stopping) return;
    stopping = true;
    await node.close();
    client.destroy();
    process.exit(code);
  }
  process.once("SIGTERM", () => void stop(0));
  process.once("SIGINT", () => void stop(0));
  try { await node.start(); }
  catch { console.error("Failed to start workerd fleet node"); await stop(1); }
}
