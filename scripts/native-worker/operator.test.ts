import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classAlias, resourceName, workerName, type NativeDeployment } from "../../cloudflare/native-worker/types";
import { parseManifest, planResources } from "../../cloudflare/native-worker/manifest";
import { LocalWorkerOperator, checkOperatorRoot, validateDeployment, workerdConfig } from "./operator";
import { ensureWorkerdRuntime } from "../../src/local/workerd-runtime";
import { migrateNativeOperator, nativeCellIds, splitNativeCells } from "./operator-migration";
import { celldId } from "../../src/local/host-state";

const native = process.env.NATIVE_WORKER_INTEGRATION === "1";
const binaryPath = process.env.WORKERD_BIN;
const runtimeOptions = { binary: binaryPath };

const token = "operator-only-test-token-with-at-least-32-characters";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function deployment(app: string = randomUUID(), greeting = "first"): NativeDeployment {
  const manifest = parseManifest({
    main: "worker.js", compatibility_date: "2026-09-01", compatibility_flags: ["nodejs_compat"],
    vars: { GREETING: greeting }, secrets: ["APP_SECRET"],
    bindings: {
      COUNTERS: { type: "durable-object", resource: "counter", class_name: "Counter" },
      CACHE: { type: "kv", resource: "cache" }, FILES: { type: "r2", resource: "files" },
      DB: { type: "d1", resource: "database" }, JOBS: { type: "queue", resource: "jobs" },
    }, triggers: { queues: ["jobs"] },
  });
  const resources = planResources(app, manifest, {});
  const source = `import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  increment() {
    this.ctx.storage.sql.exec("create table if not exists visits(n integer)");
    this.ctx.storage.sql.exec("insert into visits values(1)");
    return this.ctx.storage.sql.exec("select count(*) as n from visits").one().n;
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/request-info")) return Response.json({ origin: url.origin, pathname: url.pathname, search: url.search, headers: Object.fromEntries(request.headers) });
    if (url.pathname === "/headers") return Response.json({ headers: Object.fromEntries(request.headers), bindings: Object.keys(env).sort(), secret: env.APP_SECRET, operatorToken: process.env.NATIVE_WORKER_OPERATOR_TOKEN ?? null });
    if (url.pathname === "/echo") return new Response(request.body);
    if (url.pathname === "/restored") return Response.json({ cached: await env.CACHE.get("count"), file: await (await env.FILES.get("count")).text() });
    if (url.pathname === "/queue") { await env.JOBS.send("hello"); return new Response("queued"); }
    if (url.pathname === "/events") return Response.json(await env.CACHE.get("events", "json"));
    const count = await env.COUNTERS.get(env.COUNTERS.idFromName("one")).increment();
    await env.CACHE.put("count", String(count));
    await env.FILES.put("count", String(count));
    await env.DB.prepare("create table if not exists visits(n integer)").run();
    await env.DB.prepare("insert into visits values(?)").bind(count).run();
    return Response.json({ greeting: env.GREETING, count, cached: await env.CACHE.get("count"), file: await (await env.FILES.get("count")).text(), rows: await env.DB.prepare("select count(*) as n from visits").first("n") });
  },
  async queue(batch, env) { await env.CACHE.put("events", JSON.stringify({queue: batch.queue, bodies: batch.messages.map(m => m.body)})); batch.ackAll(); }
};`;
  const code = `${source}\nexport { Counter as ${classAlias(resources.counter!.id)} };`;
  return { app, revision: { id: hash(JSON.stringify({ source, manifest, code })), source, manifest, code, created_at: new Date().toISOString() }, resources, secrets: { APP_SECRET: "app-only-secret\nwith literal $value" } };
}

test("workerd operator refuses legacy, mixed and incomplete roots before resolving a runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-runtime-"));
  try {
    const app = join(root, "apps", randomUUID());
    const project = join(app, "project");
    await mkdir(project, { recursive: true });
    await checkOperatorRoot(root);
    await writeFile(join(app, "deployment.json"), JSON.stringify({ active: {} }));
    await expect(checkOperatorRoot(root)).rejects.toThrow("Missing native app state");
    await mkdir(join(project, ".celld", "dev"), { recursive: true });
    await expect(checkOperatorRoot(root)).rejects.toThrow("--migrate");
    await writeFile(join(project, ".celld", "dev", "objects.sqlite3"), "source");
    const operator = new LocalWorkerOperator({ root, token, binary: join(root, "must-not-execute") });
    await expect(operator.start()).rejects.toThrow("--migrate");
    await mkdir(join(project, ".workerd"));
    await expect(checkOperatorRoot(root)).rejects.toThrow("--migrate");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("migration refuses to discard pending queue messages", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-queue-"));
  try {
    const { resources } = deployment();
    const [identity] = [...nativeCellIds(resources).keys()].filter(id => id.startsWith("__Queue:"));
    const sqlitePath = join(root, "broker.sqlite");
    const broker = new Database(sqlitePath, { create: true });
    try {
      broker.exec("create table __queue_messages(id integer); insert into __queue_messages values(1)");
      const source = [{ className: "__Queue", id: identity!.slice("__Queue:".length), sqlitePath, facets: [] }];
      expect(() => splitNativeCells(source, resources)).toThrow("Drain pending native queue messages");
      broker.exec("delete from __queue_messages");
      expect(splitNativeCells(source, resources)).toEqual({ cells: [], kv: [] });
    } finally { broker.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workerd keeps stable resource aliases, consumer settings and schedules without operator credentials", () => {
  const input = deployment();
  input.revision.manifest.triggers.crons.push("15 4 * * MON");
  const config = workerdConfig(input);
  expect(config.no_bundle).toBe(true);
  expect(config.migrations[0]!.new_sqlite_classes).toEqual([classAlias(input.resources.counter!.id)]);
  expect(config.triggers.crons).toEqual(["15 4 * * MON"]);
  expect(config.queues.consumers).toEqual([{ queue: resourceName(input.resources.jobs!.id), max_batch_timeout: 0 }]);
  expect(config.vars).toEqual({ GREETING: "first" });
});

test("operator rejects invalid deployment identities and undeclared secrets", () => {
  const input = deployment();
  expect(validateDeployment(input).resources).toEqual(input.resources);
  expect(() => validateDeployment({ ...input, app: "../../other" })).toThrow("app UUID");
  expect(() => validateDeployment({ ...input, revision: { ...input.revision, id: "../revision" } })).toThrow("revision ID");
  expect(() => validateDeployment({ ...input, resources: { ...input.resources, cache: { type: "kv", id: "other-account" } } })).toThrow("resource identity");
  expect(() => validateDeployment({ ...input, secrets: { ...input.secrets, HOST_TOKEN: token } })).toThrow("app secret");
  expect(() => validateDeployment({ ...input, secrets: {} })).toThrow("Missing declared secret");
  expect(() => validateDeployment({ ...input, revision: { ...input.revision, manifest: { ...input.revision.manifest, services: [{ service: "host" }] } } })).toThrow("manifest");
});

test("operator requires authentication before parsing input or proxying", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-operator-auth-"));
  const operator = new LocalWorkerOperator({ root: directory, token });
  try {
    expect((await operator.fetch(new Request("http://operator/deploy", { method: "POST", body: "not json" }))).status).toBe(401);
    expect((await operator.fetch(new Request(`http://operator/apps/${randomUUID()}/`, { headers: { authorization: "Bearer wrong" } }))).status).toBe(401);
    const response = await operator.fetch(new Request("http://operator/deploy", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "not json" }));
    expect(response.status).toBe(400);
    expect(await response.json() as Record<string, unknown>).toEqual({ error: "Invalid JSON" });
    expect((await readdir(directory)).length).toBe(0);
  } finally { await operator.close(); await rm(directory, { recursive: true, force: true }); }
});

test.skipIf(!native)("startup crash releases ownership before runtime initialization without admitting a live contender", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-operator-startup-"));
  const marker = join(directory, "initializing.pid");
  const gate = join(directory, "version-gate");
  // Reproduce the ownerless directory left by the previous startup protocol.
  await mkdir(join(directory, "operator.lock"));
  const quotedMarker = `'${marker.replaceAll("'", "'\\''")}'`;
  await writeFile(gate, `#!/bin/sh\nprintf '%s' "$$" > ${quotedMarker}\nexec /bin/sleep 60\n`, { mode: 0o700 });
  const interrupted = Bun.spawn([process.execPath, join(import.meta.dir, "operator.ts")], {
    env: { ...process.env, NATIVE_WORKER_OPERATOR_TOKEN: token, NATIVE_WORKER_OPERATOR_ROOT: directory, WORKERD_BIN: gate },
    stdin: "ignore", stdout: "ignore", stderr: "ignore",
  });
  const options = { root: directory, token, ...runtimeOptions };
  const contender = new LocalWorkerOperator(options);
  let gatePid: number | undefined;
  try {
    const deadline = Date.now() + 10_000;
    while (!await Bun.file(marker).exists() && interrupted.exitCode === null && Date.now() < deadline) await Bun.sleep(20);
    expect(await Bun.file(marker).exists()).toBe(true);
    gatePid = Number(await readFile(marker, "utf8"));
    await expect(contender.start()).rejects.toThrow("locked");
    interrupted.kill("SIGKILL");
    await interrupted.exited;
    process.kill(gatePid, "SIGTERM");
    gatePid = undefined;
    await contender.start();
    const response = await contender.fetch(new Request("http://operator/health", { headers: { authorization: `Bearer ${token}` } }));
    expect(response.status).toBe(200);
    expect((await stat(join(directory, "operator-lock.sqlite"))).mode & 0o777).toBe(0o600);
  } finally {
    if (interrupted.exitCode === null) { interrupted.kill("SIGKILL"); await interrupted.exited; }
    if (gatePid !== undefined) { try { process.kill(gatePid, "SIGTERM"); } catch {} }
    await contender.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(!native)("workerd operator deploys native resources, retains state on update/restart, and recovers a failed update", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-operator-workerd-"));
  const options = { root: directory, token, ...runtimeOptions, startupTimeoutMs: 30_000 };
  let operator = new LocalWorkerOperator(options);
  try {
    await operator.start();
    const duplicate = new LocalWorkerOperator(options);
    await expect(duplicate.start()).rejects.toThrow("locked");
    const server = operator.serve({ port: 0 });
    const first = deployment();
    const deployResponse = await fetch(new URL("/deploy", server.url), { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(first) });
    expect(deployResponse.status, await deployResponse.clone().text()).toBe(200);
    const result = await deployResponse.json() as { revision: string; endpoint: string };
    expect(result).toEqual({ revision: first.revision.id, endpoint: `${server.url.origin}/apps/${first.app}/` });
    const call = (path = "", init?: RequestInit) => fetch(`${result.endpoint}${path}`, { ...init, headers: { ...init?.headers, authorization: `Bearer ${token}` } });
    expect(await (await call()).json() as Record<string, unknown>).toEqual({ greeting: "first", count: 1, cached: "1", file: "1", rows: 1 });
    const inspected = await (await call("headers", { headers: { cookie: "private-link=secret", "x-forwarded-host": "forged", "x-request-id": "retained" } })).json() as any;
    expect(inspected.headers.authorization).toBeUndefined();
    // The adapter's private readiness check cannot shadow an authored route.
    {
      const routed = await call(".well-known/artifacts/ready", { headers: { "x-artifacts-target-url": "https://app.example/request-info" } });
      expect(await routed.json() as any).toMatchObject({ pathname: "/request-info" });
    }
    expect(inspected.headers.cookie).toBeUndefined();
    expect(inspected.headers["x-forwarded-host"]).toBeUndefined();
    expect(inspected.headers["x-request-id"]).toBe("retained");
    expect(inspected.secret).toBe(first.secrets.APP_SECRET);
    expect(inspected.operatorToken).toBeNull();
    expect(inspected.bindings).toEqual(["APP_SECRET", "CACHE", "COUNTERS", "DB", "FILES", "GREETING", "JOBS"]);
    const routed = await (await call("request-info", { headers: {
      "x-artifacts-target-url": "https://private.example:9443/api/nested/request-info?value=two%20words&x=1",
      "x-artifacts-gateway-token": "provider-secret", "x-artifacts-app-selection": "private-selector",
      "cf-access-jwt-assertion": "private-jwt", "cf-access-client-id": "private-id", "cf-access-client-secret": "private-secret",
    } })).json() as any;
    expect(routed.origin).toBe("https://private.example:9443");
    expect(routed.pathname).toBe("/api/nested/request-info");
    expect(routed.search).toBe("?value=two%20words&x=1");
    expect(routed.headers.host).toBe("private.example:9443");
    for (const name of ["authorization", "x-artifacts-target-url", "x-artifacts-gateway-token", "x-artifacts-app-selection", "cf-access-jwt-assertion", "cf-access-client-id", "cf-access-client-secret"]) expect(routed.headers[name]).toBeUndefined();
    expect((await call("request-info", { headers: { "x-artifacts-target-url": "file:///etc/passwd" } })).status).toBe(400);
    expect(await (await call("echo", { method: "POST", body: "streamed-body" })).text()).toBe("streamed-body");
    expect(await (await call("queue")).text()).toBe("queued");
    let events: any;
    const queueDeadline = Date.now() + 10_000;
    do { events = await (await call("events")).json(); if (events) break; await Bun.sleep(100); } while (Date.now() < queueDeadline);
    expect(events).toEqual({ queue: resourceName(first.resources.jobs!.id), bodies: ["hello"] });

    const second = deployment(first.app, "second");
    // Renaming the authored class retains the generated physical namespace.
    const counterBinding = second.revision.manifest.bindings.COUNTERS!;
    if (counterBinding.type !== "durable-object") throw new Error("Fixture requires a Durable Object");
    counterBinding.class_name = "RenamedCounter";
    second.revision.code = second.revision.code.replaceAll("Counter", "RenamedCounter");
    second.revision.source = second.revision.source.replaceAll("Counter", "RenamedCounter");
    second.revision.id = hash(JSON.stringify(second.revision));
    await operator.deploy(second, server.url.origin);
    expect(await (await call()).json() as Record<string, unknown>).toEqual({ greeting: "second", count: 2, cached: "2", file: "2", rows: 2 });
    expect((await call("", { headers: { upgrade: "websocket" } })).status).toBe(501);
    const pidFile = join(directory, "apps", first.app, "runtime.pid");
    const exitedPid = Number(await readFile(pidFile, "utf8"));
    process.kill(exitedPid, "SIGTERM");
    const restartDeadline = Date.now() + 15_000;
    let recovered = false;
    do {
      await Bun.sleep(100);
      try { recovered = Number(await readFile(pidFile, "utf8")) !== exitedPid && (await call("headers")).ok; } catch {}
    } while (!recovered && Date.now() < restartDeadline);
    expect(recovered).toBe(true);
    const invalid = structuredClone(second);
    invalid.revision.id = hash("invalid update");
    invalid.revision.code = "this is not valid javascript";
    await expect(operator.deploy(invalid, server.url.origin)).rejects.toThrow("ready");
    expect(await (await call()).json() as Record<string, unknown>).toEqual({ greeting: "second", count: 3, cached: "3", file: "3", rows: 3 });
    const failed = JSON.parse(await readFile(join(directory, "apps", first.app, "deployment.json"), "utf8"));
    expect(failed.desired.revision.id).toBe(invalid.revision.id);
    expect(failed.active.revision.id).toBe(second.revision.id);
    await operator.deploy(second, server.url.origin);
    const alteredResource = structuredClone(second);
    alteredResource.resources.counter!.id = hash("different counter");
    await expect(operator.deploy(alteredResource, server.url.origin)).rejects.toThrow("cannot change");
    const conflictingRevision = structuredClone(second);
    conflictingRevision.revision.code += "\n// changed";
    await expect(operator.deploy(conflictingRevision, server.url.origin)).rejects.toThrow("immutable");

    const appDir = join(directory, "apps", first.app);
    const revisionText = await readFile(join(appDir, "revisions", `${second.revision.id}.json`), "utf8");
    const journalText = await readFile(join(appDir, "deployment.json"), "utf8");
    expect(revisionText).not.toContain("app-only-secret");
    expect(journalText).not.toContain("app-only-secret");
    const secretFiles = await readdir(join(appDir, "secrets"));
    expect(secretFiles.length).toBe(1);
    expect((await stat(join(appDir, "secrets", secretFiles[0]!))).mode & 0o777).toBe(0o600);
    expect((await stat(join(appDir, "project", "wrangler.jsonc"))).mode & 0o777).toBe(0o600);
    await operator.close();
    operator = new LocalWorkerOperator(options);
    await operator.start();
    const restarted = operator.serve({ port: 0 });
    const response = await fetch(`${restarted.url.origin}/apps/${first.app}/`, { headers: { authorization: `Bearer ${token}` } });
    expect(await response.json() as Record<string, unknown>).toEqual({ greeting: "second", count: 4, cached: "4", file: "4", rows: 4 });
  } finally { await operator.close(); await rm(directory, { recursive: true, force: true }); }
}, 180_000);

for (const failedStarts of [1, 3]) test.skipIf(!native)(`automatic recovery retries ${failedStarts} failed startups within its budget and preserves storage`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-operator-retries-"));
  const binary = binaryPath ?? await ensureWorkerdRuntime({ dataRoot: join(directory, "runtime") });
  const wrapper = join(directory, "runtime-launcher");
  const failures = join(directory, "remaining-failures");
  const launches = join(directory, "launches");
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(failures, "0");
  await writeFile(launches, "");
  // Fail actual runtime startups before readiness, while passing through version
  // checks and successful launches to the real runtime binary.
  await writeFile(wrapper, `#!/bin/sh
if [ "$1" = serve ]; then
  printf 'launch\\n' >> ${quote(launches)}
  remaining=$(cat ${quote(failures)})
  if [ "$remaining" -gt 0 ]; then
    printf '%s' "$((remaining - 1))" > ${quote(failures)}
    exit 1
  fi
fi
exec ${quote(binary)} "$@"
`, { mode: 0o700 });
  const operator = new LocalWorkerOperator({ root: join(directory, "operator"), token, binary: wrapper });
  try {
    await operator.start();
    const server = operator.serve({ port: 0 });
    const input = deployment();
    const result = await operator.deploy(input, server.url.origin);
    const call = (path = "") => fetch(result.endpoint + path, { headers: { authorization: `Bearer ${token}` } });
    expect((await (await call()).json() as any).count).toBe(1);
    await writeFile(failures, String(failedStarts));
    const pid = Number(await readFile(join(directory, "operator", "apps", input.app, "runtime.pid"), "utf8"));
    process.kill(pid, "SIGTERM");
    const launchCount = async () => (await readFile(launches, "utf8")).trim().split("\n").length;
    const expectedLaunches = failedStarts === 1 ? 3 : 4;
    const deadline = Date.now() + 20_000;
    let response: Response | undefined;
    do {
      await Bun.sleep(100);
      response = await call("headers");
      if (await launchCount() === expectedLaunches && (failedStarts === 3 || response.ok)) break;
      await response.body?.cancel();
    } while (Date.now() < deadline);
    expect(await launchCount()).toBe(expectedLaunches);
    if (failedStarts === 1) {
      expect(response!.status).toBe(200);
      await response!.body?.cancel();
      expect((await (await call()).json() as any).count).toBe(2);
    } else {
      await response?.body?.cancel();
      // Allow enough time for an erroneous fourth retry to run.
      await Bun.sleep(4500);
      expect(await launchCount()).toBe(4);
      expect((await call()).status).toBe(503);
      await operator.deploy(input, server.url.origin);
      expect((await (await call()).json() as any).count).toBe(2);
      expect(await launchCount()).toBe(5);
    }
  } finally { await operator.close(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);

test.skipIf(!native)("routing preserves WorkerEntrypoint class fetch context and native queue handlers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-operator-entrypoint-"));
  const operator = new LocalWorkerOperator({ root: directory, token, ...runtimeOptions });
  try {
    await operator.start();
    const server = operator.serve({ port: 0 });
    const input = deployment();
    input.revision.source = `import { WorkerEntrypoint, DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {}
export default class App extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/queue") { await this.env.JOBS.send("class-message"); return new Response("queued"); }
    if (url.pathname === "/events") return Response.json(await this.env.CACHE.get("events", "json"));
    return Response.json({ origin: url.origin, path: url.pathname, search: url.search, target: request.headers.get("x-artifacts-target-url"), greeting: this.env.GREETING });
  }
  async queue(batch) { await this.env.CACHE.put("events", JSON.stringify(batch.messages.map(message => message.body))); batch.ackAll(); }
  async scheduled() { await this.env.CACHE.put("scheduled", "class-event"); }
}`;
    input.revision.code = `${input.revision.source}\nexport { Counter as ${classAlias(input.resources.counter!.id)} };`;
    input.revision.id = hash(input.revision.code);
    const result = await operator.deploy(input, server.url.origin);
    const call = (path: string, target?: string) => fetch(`${result.endpoint}${path}`, { headers: { authorization: `Bearer ${token}`, ...(target ? { "x-artifacts-target-url": target } : {}) } });
    expect(await (await call("inspect", "https://class.example/deep/path?a=1")).json() as any).toEqual({ origin: "https://class.example", path: "/deep/path", search: "?a=1", target: null, greeting: "first" });
    expect(await (await call("queue")).text()).toBe("queued");
    let events: unknown;
    const deadline = Date.now() + 10_000;
    do { events = await (await call("events")).json(); if (events) break; await Bun.sleep(100); } while (Date.now() < deadline);
    expect(events).toEqual(["class-message"]);
  } finally { await operator.close(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);

test.skipIf(!native)("operator process crash recovers its orphan runtime before reopening retained storage", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-operator-crash-"));
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const origin = `http://127.0.0.1:${listener.port}`;
  listener.stop(true);
  const children: ReturnType<typeof Bun.spawn>[] = [];
  let logs = "";
  const spawn = () => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "operator.ts")], {
      env: { ...process.env, NATIVE_WORKER_OPERATOR_TOKEN: token, NATIVE_WORKER_OPERATOR_ROOT: directory, NATIVE_WORKER_OPERATOR_PORT: new URL(origin).port },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    children.push(child);
    for (const stream of [child.stdout, child.stderr]) if (stream && typeof stream !== "number") void (async () => { for await (const chunk of stream) logs = (logs + new TextDecoder().decode(chunk)).slice(-8192); })();
    return child;
  };
  const request = (path: string, init?: RequestInit) => fetch(`${origin}${path}`, { ...init, headers: { authorization: `Bearer ${token}` } });
  const ready = async (child: ReturnType<typeof Bun.spawn>) => {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && child.exitCode === null) {
      try { if ((await request("/health")).ok) return; } catch {}
      await Bun.sleep(100);
    }
    throw new Error("Operator process did not start");
  };
  try {
    const first = spawn();
    await ready(first);
    const input = deployment();
    expect((await request("/deploy", { method: "POST", body: JSON.stringify(input) })).status).toBe(200);
    expect((await (await request(`/apps/${input.app}/`)).json() as any).count).toBe(1);
    const previousPid = Number(await readFile(join(directory, "apps", input.app, "runtime.pid"), "utf8"));
    first.kill("SIGKILL");
    await first.exited;
    const second = spawn();
    await ready(second);
    expect(Number(await readFile(join(directory, "apps", input.app, "runtime.pid"), "utf8")), logs).not.toBe(previousPid);
    expect((await (await request(`/apps/${input.app}/`)).json() as any).count).toBe(2);
  } finally {
    for (const child of children) if (child.exitCode === null) { child.kill("SIGTERM"); await child.exited; }
    await rm(directory, { recursive: true, force: true });
  }
}, 180_000);

// Only the migration fixture runs an externally supplied celld executable.
// Recreate a stopped installation without shipping its old operator.
async function seedLegacyOperator(root: string, app: NativeDeployment) {
  const dir = join(root, "apps", app.app);
  const project = join(dir, "project");
  const secretFile = randomUUID() + ".json";
  for (const subdir of ["secrets", "revisions", "project"]) await mkdir(join(dir, subdir), { recursive: true });
  const { secrets, ...saved } = app;
  await writeFile(join(dir, "secrets", secretFile), JSON.stringify(secrets));
  await writeFile(join(dir, "revisions", app.revision.id + ".json"), JSON.stringify(app.revision));
  await writeFile(join(dir, "deployment.json"), JSON.stringify({ active: { ...saved, secretFile }, resources: app.resources }));
  const { no_bundle: _, ...bindings } = workerdConfig(app);
  await writeFile(join(project, "wrangler.jsonc"), JSON.stringify({ ...bindings, vars: { ...bindings.vars, ...secrets } }));
  await writeFile(join(project, "worker.js"), app.revision.code);
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  const child = Bun.spawn([process.env.CELLD_BIN!, "dev", project, "--host", "127.0.0.1", "--port", String(port), "--no-watch"], {
    cwd: project, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    env: { HOME: root, PATH: process.env.PATH, CELLD_ESBUILD: join(import.meta.dir, "../../node_modules/.bin/esbuild") },
  });
  try {
    const base = "http://127.0.0.1:" + port;
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline && child.exitCode === null) {
      const check = await fetch(base + "/.well-known/celld/health", { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
      await check?.body?.cancel();
      if (check?.ok) {
        expect(await (await fetch(base)).json() as any).toMatchObject({ count: 1, rows: 1 });
        return;
      }
      await Bun.sleep(100);
    }
    throw new Error("Could not seed the offline migration fixture");
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    const timeout = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 45000);
    try { await child.exited; } finally { clearTimeout(timeout); }
  }
}

test.skipIf(!native || !process.env.CELLD_BIN)("migrates a stopped celld operator into a new workerd root and preserves the original", async () => {
  const directory = await mkdtemp(join(tmpdir(), "native-migration-"));
  const source = join(directory, "legacy"), target = join(directory, "destination");
  const fresh = new LocalWorkerOperator({ root: target, token, binary: process.env.WORKERD_BIN });
  const app = deployment();
  const invoke = (operator: LocalWorkerOperator, path = "") => operator.fetch(new Request("http://operator/apps/" + app.app + "/" + path, { headers: { authorization: "Bearer " + token } }));
  try {
    await seedLegacyOperator(source, app);
    const lock = new Database(join(source, "operator-lock.sqlite"), { create: true });
    try {
      lock.exec("begin exclusive");
      await expect(migrateNativeOperator(source, target, process.env.WORKERD_BIN, validateDeployment)).rejects.toThrow();
    } finally { lock.close(); }
    const legacyPath = join(source, "apps", app.app, "project", ".celld", "dev", "objects.sqlite3");
    const original = await stat(legacyPath);
    const alias = classAlias(app.resources.counter!.id);
    const worker = workerName(app.app);
    const id = celldId(`cells:v1:${worker.length}:${worker}:${alias}`, "one");
    const mapping = join(directory, "names.json");
    await writeFile(mapping, JSON.stringify({ [alias + ":" + id]: "one" }));
    const convert = Bun.spawn([process.execPath, join(import.meta.dir, "operator.ts"), "--migrate", target, "--names", mapping], {
      env: { ...process.env, NATIVE_WORKER_OPERATOR_ROOT: source }, stdin: "ignore", stdout: "ignore", stderr: "pipe",
    });
    const diagnostics = await new Response(convert.stderr).text();
    expect(await convert.exited, diagnostics).toBe(0);
    expect((await stat(legacyPath)).mtimeMs).toBe(original.mtimeMs);
    await expect(migrateNativeOperator(source, target, process.env.WORKERD_BIN, validateDeployment)).rejects.toThrow("nonexistent");
    await fresh.start();
    expect((await (await invoke(fresh, "headers")).json() as any).secret).toBe(app.secrets.APP_SECRET);
    expect(await (await invoke(fresh, "restored")).json() as any).toEqual({ cached: "1", file: "1" });
    expect(await (await invoke(fresh)).json() as any).toMatchObject({ count: 2, rows: 2 });
  } finally {
    await fresh.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 180_000);
