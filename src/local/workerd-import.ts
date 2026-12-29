import { Buffer } from "node:buffer";
import { constants as sqlite, Database } from "bun:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { CelldBlob, CelldCell } from "./celld-reader";
import { workerdNamespaces, writeWorkerdConfig } from "./workerd-config";

type MaintenanceOptions = {
  project: string;
  dataDir: string;
  config: Record<string, any>;
  executable: string;
  signal?: AbortSignal;
  clusterBucket?: string;
  workerExtra?: string;
};
export type Maintenance = {
  call(path: string, init?: RequestInit): Promise<Response>;
  stop(): Promise<void>;
};

// Only this module and trusted maintenance handlers run during conversion.
// No app source, user-defined bindings, asset handlers, crons or plugins run.
function maintenanceSource(config: MaintenanceOptions["config"], token: string, challenge: string, extra: string) {
  const namespaces = [...workerdNamespaces(config).keys()];
  const classes = namespaces.map((name, i) =>
    `class Actor${i} extends MaintenanceCell {} export { Actor${i} as ${JSON.stringify(name)} };`).join("\n");
  const bindings = config.durable_objects?.bindings ?? [];
  const buckets = config.r2_buckets ?? [];
  return `import { DurableObject } from "cloudflare:workers";
const actors = new Map(${JSON.stringify(bindings.map((b: any) => [b.class_name, b.name]))});
const buckets = new Map(${JSON.stringify(buckets.map((b: any) => [b.bucket_name ?? b.binding, b.binding]))});
const encode = s => btoa(Array.from(new TextEncoder().encode(JSON.stringify(s)), n => String.fromCharCode(n)).join(""));
const decode = s => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(s), c => c.charCodeAt(0))));
class MaintenanceCell extends DurableObject {
  async alarm() { await this.ctx.storage.setAlarm(Date.now() + 60000); }
  async fetch(request) {
    const url = new URL(request.url);
    const facet = url.searchParams.get("facet");
    if (facet !== null) {
      url.searchParams.delete("facet");
      return this.ctx.facets.get(facet, () => ({class: this.ctx.exports.ImportFacet({})}))
        .fetch(new Request(url, request));
    }
    return handleCell(this, request);
  }
}
export class ImportFacet extends MaintenanceCell {}
${classes}
${extra}
export default {
  async fetch(request, env) {
    if (request.headers.get("authorization") !== "Bearer ${token}") return new Response(null, {status: 403});
    const url = new URL(request.url);
    const p = url.searchParams;
    if (url.pathname === "/ready") return new Response("${challenge}");
    if (url.pathname === "/id" || url.pathname === "/cells") {
      const ns = env[actors.get(p.get("class"))];
      if (!ns || !p.has("name")) return new Response(null, {status: 400});
      const id = ns.idFromName(p.get("name"));
      if (url.pathname === "/id") return new Response(id.toString());
      return ns.get(id).fetch(request);
    }
    if (url.pathname === "/blob") {
      const bucket = env[buckets.get(p.get("bucket"))], key = p.get("key");
      if (!bucket || !key) return new Response(null, {status: 400});
      if (request.method === "POST") {
        const meta = decode(request.headers.get("x-metadata"));
        if (meta.httpMetadata.cacheExpiry) meta.httpMetadata.cacheExpiry = new Date(meta.httpMetadata.cacheExpiry);
        const saved = await bucket.put(key, request.body ?? new Uint8Array(), {...meta,onlyIf:{etagDoesNotMatch:"*"}});
        return new Response(null, {status: saved ? 201 : 409});
      }
      const obj = await bucket.get(key);
      if (!obj) return new Response(null,{status:404});
      const metadata = {httpMetadata:obj.httpMetadata ?? {},customMetadata:obj.customMetadata ?? {}};
      return new Response(obj.body, {headers:{"x-metadata":encode(metadata)}});
    }
    if (typeof handleExtra === "function") return handleExtra(request, env);
    return new Response(null,{status:404});
  }
};`;
}

function freePort(): number {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

/** A private maintenance instance. Its caller owns the scratch and staging roots. */
export async function launchMaintenance(options: MaintenanceOptions): Promise<Maintenance> {
  const { config, signal, clusterBucket } = options;
  signal?.throwIfAborted();
  await mkdir(options.project, { recursive: true, mode: 0o700 });
  const project = await mkdtemp(join(resolve(options.project), "maintenance-"));
  const token = Buffer.from(randomBytes(32)).toString("hex"), challenge = randomUUID();
  const port = freePort();
  const base = "http://127.0.0.1:" + port;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let stopping: Promise<void> | undefined;
  function stop() {
    return stopping ??= (async () => {
      if (proc && (proc.exitCode !== null || proc.signalCode)) throw new Error("workerd migration service exited unexpectedly");
      if (proc) {
        proc.kill("SIGTERM");
        const timer = setTimeout(() => { if (proc?.exitCode === null) proc.kill("SIGKILL"); }, 30000);
        try {
          const exit = await proc.exited;
          if (exit !== 0 && proc.signalCode !== "SIGTERM") throw new Error("workerd migration service did not stop cleanly");
        } finally { clearTimeout(timer); }
      }
    })().finally(() => rm(project, { recursive: true, force: true }));
  }
  async function call(path: string, init: RequestInit = {}) {
    signal?.throwIfAborted();
    if (!proc || proc.exitCode !== null || proc.signalCode || stopping) throw new Error("workerd migration service stopped");
    const url = new URL(path, base);
    if (url.origin !== base) throw new Error("Invalid maintenance request");
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer " + token);
    const signals = [AbortSignal.timeout(120000)];
    if (signal) signals.push(signal);
    if (init.signal) signals.push(init.signal);
    try {
      return await fetch(url, { ...init, signal: AbortSignal.any(signals), headers, redirect: "error" });
    } catch {
      signal?.throwIfAborted();
      // Transport errors can include URLs, request headers and serialized values.
      throw new Error("Cannot reach the workerd migration service");
    }
  }
  try {
    const source = maintenanceSource(config, token, challenge, options.workerExtra ?? localHandlers);
    await writeFile(join(project, "maintenance.js"), source, { mode: 0o600, flag: "wx" });
    const path = await writeWorkerdConfig({ project, dataDir: options.dataDir, port, cluster: !!clusterBucket, config: {
      name: config.name, main: "maintenance.js", compatibility_date: "2026-09-06",
      durable_objects: config.durable_objects, migrations: config.migrations,
      r2_buckets: config.r2_buckets, d1_databases: config.d1_databases, kv_namespaces: config.kv_namespaces,
    } });
    const args = [options.executable, "serve", "--experimental", path];
    const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: project };
    if (clusterBucket) {
      if (!process.env.WORKERD_CLUSTER_KEY && !process.env.WORKERD_CLUSTER_KEY_FILE) throw new Error("Missing cluster key for workerd import");
      Object.assign(env, process.env, { WORKERD_CLUSTER_BUCKET: clusterBucket });
      args.push("--cluster-addr", "127.0.0.1:" + freePort());
    }
    // A runtime error can quote the maintenance source (including its temporary
    // access token) or a failed application data conversion. Never forward it.
    proc = Bun.spawn(args, { cwd: project, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline && proc.exitCode === null && !proc.signalCode) {
      signal?.throwIfAborted();
      const response = await call("/ready", { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
      if (response && response.ok && await response.text() === challenge) return { call, stop };
      await response?.body?.cancel().catch(() => {});
      await Bun.sleep(100);
    }
    throw new Error("workerd failed to start its migration service");
  } catch (error) {
    await stop();
    throw error;
  }
}

async function checked(response: Response, operation: string): Promise<Response> {
  if (response.ok) return response;
  await response.body?.cancel();
  throw new Error(`${operation} failed (HTTP ${response.status})`);
}

export async function transferBlob(service: Maintenance, blob: CelldBlob, canvasFile = false): Promise<void> {
  const path = "/blob?" + new URLSearchParams({ bucket: blob.bucket, key: blob.key });
  // R2 assigns a new time on put(). Carry the original for the trusted
  // Canvas file service only, leaving native apps' own metadata unchanged.
  const customMetadata = { ...blob.customMetadata };
  if (canvasFile && blob.uploaded !== undefined) {
    if (Object.hasOwn(customMetadata, "artifacts-uploaded")) throw new Error("Conflicting Canvas file upload time");
    customMetadata["artifacts-uploaded"] = new Date(blob.uploaded).toISOString();
  }
  const metadata = { httpMetadata: blob.httpMetadata, customMetadata };
  const written = await checked(await service.call(path, {
    method: "POST", body: Uint8Array.from(blob.body),
    headers: { "x-metadata": Buffer.from(JSON.stringify(metadata)).toString("base64") },
  }), "R2 import");
  await written.body?.cancel();
  const read = await checked(await service.call(path), "R2 readback");
  const actual = JSON.parse(Buffer.from(read.headers.get("x-metadata") ?? "", "base64").toString());
  const data = Buffer.from(await read.arrayBuffer());
  if (!isDeepStrictEqual(actual, JSON.parse(JSON.stringify(metadata))) || !data.equals(blob.body)) {
    throw new Error("R2 verification failed: content or metadata differs");
  }
}

const localHandlers = `
async function handleCell(cell, request) {
  const input = await request.json(), s = cell.ctx.storage;
  if (input.op === "init") {
    await s.put(input.marker, true);
    return new Response("ok");
  }
  if (input.op === "legacy") {
    await s.put(input.key, JSON.parse(input.json));
    return new Response("ok");
  }
  if (input.op === "verify") {
    // Read through V8, not just SQLite: every saved value must be decodable.
    let after, n = 0;
    for (;;) {
      const page = await s.list({limit: 16, ...(after === undefined ? {} : {startAfter: after})});
      if (page.size === 0) break;
      for (const key of page.keys()) after = key;
      n += page.size;
    }
    if (input.alarm !== null) {
      await s.setAlarm(input.alarm);
      if (await s.getAlarm() !== input.alarm) throw new Error("Could not arm alarm");
    }
    return Response.json({kv:n});
  }
  return new Response(null,{status:400});
}
async function handleExtra(request,env) {
  if (new URL(request.url).pathname !== "/d1") return new Response(null,{status:404});
  const {binding,marker} = await request.json();
  if (marker) {
    await env[binding].prepare("create table artifacts_migration_marker(value text)").run();
    await env[binding].prepare("insert into artifacts_migration_marker values (?)").bind(marker).run();
  }
  const result = await env[binding].prepare("select count(*) as n from sqlite_schema").first();
  return Response.json(result);
}`;

type Target = {
  source: string;
  destination: string;
  marker: string;
  path: string;
  d1?: string;
  alarm: number | null;
  kv: number;
  legacy: number;
};

async function post(service: Maintenance, path: string, body: unknown) {
  return checked(await service.call(path, { method: "POST", body: JSON.stringify(body) }), "Durable Object import");
}

function regularFile(path: string) {
  if (!lstatSync(path).isFile()) throw new Error("Expected a regular migration database");
}

function verifyDatabase(db: Database) {
  const result = db.query("pragma integrity_check").values();
  if (result.length !== 1 || result[0]?.[0] !== "ok") throw new Error("SQLite integrity check failed");
}

function checkpoint(db: Database) {
  const [busy, frames, copied] = db.query("pragma wal_checkpoint(truncate)").values()[0] ?? [];
  if (busy !== 0 || frames !== copied) throw new Error("Could not checkpoint the staged database");
}

function prepareDatabase(target: Target) {
  const { source, destination, marker, d1 } = target;
  regularFile(source);
  regularFile(destination);
  if (existsSync(source + "-wal") && statSync(source + "-wal").size) {
    throw new Error("Expected a checkpointed celld snapshot");
  }
  const seed = new Database(destination, { readwrite: true, create: false });
  try {
    // An unexpected file layout in a future workerd must never transpose two databases.
    const sql = d1 ? "select 1 from artifacts_migration_marker where value = ?" : "select 1 from _cf_KV where key = ?";
    if (!seed.query(sql).get(marker)) throw new Error("Unexpected workerd database identity");
    checkpoint(seed);
  } finally { seed.close(); }
  const next = destination + "." + randomUUID();
  copyFileSync(source, next, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
  const db = new Database(next, { readwrite: true, create: false });
  try {
    // Keep the user database intact, including implicit rowids, AUTOINCREMENT,
    // 64-bit integers, FTS indexes, triggers and arbitrary binary columns.
    db.exec("pragma trusted_schema = off; pragma foreign_keys = off; pragma temp_store = memory;");
    const tables = new Set(db.query<{ name: string }, []>("select name from sqlite_schema where type = 'table'").all().map(t => t.name));
    const internal = ["_cf_KV", "_cf_ALARM", "_cf_METADATA", "_cf_WAKE", "_cf_FACETS", "_litestream_seq", "_litestream_lock"];
    for (const name of tables) if (/^_cf_/i.test(name) && !internal.includes(name)) {
      throw new Error("Unrecognized celld internal table");
    }
    if (tables.has("_cf_ALARM")) {
      const alarms = db.query<{ at_ms: number }, []>("select at_ms from _cf_ALARM").all();
      if (alarms.length && (alarms.length !== 1 || d1 || !Number.isSafeInteger(alarms[0].at_ms) || alarms[0].at_ms < 0 ||
        alarms[0].at_ms > 9223372036854 || new URLSearchParams(target.path.split("?")[1]).has("facet"))) {
        throw new Error("Unsupported celld alarm");
      }
      target.alarm = alarms[0]?.at_ms ?? null;
    }
    db.transaction(() => {
      if (tables.has("_cf_KV")) {
        // celld/js/storage_ops.rs writes the same V8 wire format as workerd.
        // Persistent capability rows are specific to celld and cannot be replayed.
        const rows = db.query<{ total: number; legacy: number; bad: number; scopes: number }, []>(`
          select count(*) as total, count(*) filter (where typeof(v) = 'text') as legacy,
            count(*) filter (where typeof(k) <> 'text' or (typeof(v) <> 'text' and
             (typeof(v) <> 'blob' or substr(v,1,1) <> x'ff'))) as bad,
            count(distinct scope) as scopes from _cf_KV`).get()!;
        if (rows.bad || rows.scopes > 1 || (d1 && rows.total)) throw new Error("Unsupported celld KV encoding or scope");
        target.kv = rows.total;
        target.legacy = rows.legacy;
        db.exec(`create table _cf_workerd_import(key text primary key, value blob) without rowid;
          insert into _cf_workerd_import select k,v from _cf_KV where typeof(v) = 'blob';`);
      }
      for (const name of internal) if (tables.has(name)) db.exec(`drop table "${name}"`);
      if (tables.has("_cf_KV")) db.exec("alter table _cf_workerd_import rename to _cf_KV");
    })();
    verifyDatabase(db);
    checkpoint(db);
  } finally { db.close(); }
  // Only the scratch files created by the maintenance worker are replaced.
  for (const path of [next, destination]) for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(path + suffix)) unlinkSync(path + suffix);
  }
  renameSync(next, destination);
}

async function verifyTarget(service: Maintenance, target: Target, safeTime: number) {
  if (target.d1) {
    const response = await post(service, "/d1", { binding: target.d1 });
    const result = await response.json() as { n: number };
    if (typeof result?.n !== "number") throw new Error("D1 verification failed");
    return;
  }
  if (target.legacy) {
    const db = new Database(pathToFileURL(target.source).href + "?mode=ro&immutable=1",
      sqlite.SQLITE_OPEN_URI | sqlite.SQLITE_OPEN_READONLY);
    try {
      const stmt = db.query<{ k: string; v: string }, []>("select k,v from _cf_KV where typeof(v)='text'");
      for (const { k, v } of stmt.iterate()) {
        await (await post(service, target.path, { op: "legacy", key: k, json: v })).body?.cancel();
      }
    } finally { db.close(); }
  }
  const response = await post(service, target.path, { op: "verify", alarm: target.alarm === null ? null : safeTime });
  if ((await response.json() as { kv: number }).kv !== target.kv) throw new Error("KV row count differs after migration");
}

// Pinned workerd keeps one timestamp on the object and another in its namespace
// scheduler (sqlite-metadata.h and server/alarm_store.rs). Let workerd author
// both rows, then replace their parked wake time offline. Already-due alarms
// cannot fire in the importer, even for migrations lasting hours.
function activateAlarm(target: Target, safeTime: number) {
  const id = basename(target.destination, ".sqlite");
  const scheduler = join(dirname(target.destination), "metadata.sqlite");
  const ns = (ms: number) => (BigInt(ms) * 1000000n).toString();
  for (const [path, sql, ...rest] of [
    [target.destination, "update _cf_METADATA set value = cast(? as integer) where key = 1 and value = cast(? as integer)"],
    [scheduler, "update _cf_ALARM set scheduled_time = cast(? as integer) where scheduled_time = cast(? as integer) and actor_id = ?", id],
  ]) {
    regularFile(path);
    const db = new Database(path, { readwrite: true, create: false });
    try {
      const result = db.query(sql).run(ns(target.alarm!), ns(safeTime), ...rest);
      if (result.changes !== 1) throw new Error("workerd alarm storage has changed, refusing to promote the import");
      checkpoint(db);
    } finally { db.close(); }
  }
}

function findD1(dir: string, marker: string) {
  for (const file of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.sqlite$/.test(file)) continue;
    const path = join(dir, file);
    const db = new Database(path, { readwrite: true, create: false });
    try {
      if (db.query("select 1 from artifacts_migration_marker where value = ?").get(marker)) return path;
    } finally { db.close(); }
  }
  throw new Error("No matching D1 destination");
}

export type WorkerdImportOptions = Omit<MaintenanceOptions, "clusterBucket" | "workerExtra"> & {
  cells: CelldCell[];
  blobs: () => Iterable<CelldBlob>;
};

export async function importWorkerdStore(options: WorkerdImportOptions) {
  const { cells, config, signal } = options;
  const data = resolve(options.dataDir);
  await mkdir(data, { recursive: true, mode: 0o700 });
  if (!lstatSync(data).isDirectory() || readdirSync(data).length) throw new Error("Workerd staging directory must be empty");
  const counts = { cells: cells.length, facets: 0, blobs: 0, alarms: 0, kv: 0 };
  const targets: Target[] = [];
  const files = new Map<string, string>();
  const names = workerdNamespaces(config);
  const service = await launchMaintenance(options);
  try {
    for (const cell of cells) {
      signal?.throwIfAborted();
      if (cell.name === undefined) throw new Error("Missing logical name for " + cell.className);
      const item = { marker: randomUUID(), alarm: null, kv: 0, legacy: 0, source: cell.sqlitePath };
      if (cell.className === "__D1Database") {
        const binding = config.d1_databases?.find((d: any) => (d.preview_database_id ?? d.database_id ?? d.binding) === cell.name)?.binding;
        if (!binding || cell.facets.length) throw new Error("No matching workerd D1 binding");
        await (await post(service, "/d1", { binding, marker: item.marker })).body?.cancel();
        targets.push({ ...item, path: "/d1", destination: "", d1: binding });
        continue;
      }
      const ns = names.get(cell.className);
      if (!ns) throw new Error("No workerd namespace for " + cell.className);
      const query = new URLSearchParams({ class: cell.className, name: cell.name });
      const id = await (await checked(await service.call("/id?" + query), "Object ID lookup")).text();
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid workerd object ID");
      if (cell.className === "CanvasFiles" || cell.className === "ArtifactFiles") files.set(cell.id, id);
      const base = join(data, ns.uniqueKey, id);
      for (let i = 0; i <= cell.facets.length; ++i) {
        const facet = cell.facets[i - 1];
        if (facet) { query.set("facet", facet.name); counts.facets++; }
        const path = "/cells?" + query;
        const marker = randomUUID();
        await (await post(service, path, { op: "init", marker })).body?.cancel();
        targets.push({ ...item, path, marker, source: facet?.sqlitePath ?? cell.sqlitePath,
          destination: base + (facet ? "." + i : "") + ".sqlite" });
      }
    }
    for (const blob of options.blobs()) {
      signal?.throwIfAborted();
      const bucket = config.r2_buckets?.find((b: any) => (b.bucket_name ?? b.binding) === blob.bucket);
      const key = bucket?.binding === "FILES" && (names.has("CanvasFiles") || names.has("ArtifactFiles")) ? blob.key.replace(/^canvases\/([a-f0-9]{64})\//, (_, oldId) => {
        const id = files.get(oldId);
        if (!id) throw new Error("An uploaded file has no matching CanvasFiles object");
        return "canvases/" + id + "/";
      }) : blob.key;
      await transferBlob(service, { ...blob, key }, key !== blob.key);
      counts.blobs++;
    }
  } finally { await service.stop(); }
  for (const t of targets) if (t.d1) t.destination = findD1(join(data, "d1", "D1Database"), t.marker);
  if (new Set(targets.map(t => t.destination)).size !== targets.length) throw new Error("Multiple sources mapped to one workerd database");
  for (const t of targets) {
    signal?.throwIfAborted();
    prepareDatabase(t);
    counts.kv += t.kv;
    if (t.alarm !== null) counts.alarms++;
  }
  if (targets.length) {
    const verify = await launchMaintenance(options);
    const parked = Date.now() + 365 * 86400000;
    try {
      for (const t of targets) await verifyTarget(verify, t, parked);
    } finally { await verify.stop(); }
    for (const t of targets) if (t.alarm !== null) activateAlarm(t, parked);
  }
  return counts;
}
