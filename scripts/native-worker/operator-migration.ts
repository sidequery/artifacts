import { constants, Database } from "bun:sqlite";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import type { ResourceLedger } from "../../cloudflare/native-worker/manifest";
import { classAlias, resourceName, workerName, type NativeDeployment } from "../../cloudflare/native-worker/types";
import { readCelldStore, type CelldCell } from "../../src/local/celld-reader";
import { celldId, resolveCelldNames } from "../../src/local/host-state";
import { importWorkerdStore } from "../../src/local/workerd-import";
import { importHostKv } from "../../src/local/celld-kv";
import { ensureWorkerdRuntime } from "../../src/local/workerd-runtime";
import type { Journal } from "./operator";
export { kvEntries, nativeKvHandler, transferKv, type NativeKvEntry } from "../../src/local/celld-kv";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = /^[0-9a-f]{64}$/;

// These are fully recovered LTX snapshots with no live writer or WAL.
// A bare read-only connection can still require a writable SHM on macOS.
function snapshot(path: string) {
  return new Database(pathToFileURL(path).href + "?mode=ro&immutable=1",
    constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_READONLY);
}

// Import the whole ledger, even a currently unbound resource that an older
// revision could restore. Never load the authored code, secrets or triggers.
export function nativeImportConfig(deployment: Omit<NativeDeployment, "secrets">) {
  const objects: { name: string; class_name: string }[] = [];
  const kv: { binding: string; id: string }[] = [];
  const buckets: { binding: string; bucket_name: string }[] = [];
  const databases: { binding: string; database_id: string }[] = [];
  for (const { type, id } of Object.values(deployment.resources)) {
    if (!hash.test(id)) throw new Error("Invalid native resource ID");
    switch (type) {
      case "durable-object": objects.push({ name: "do_" + id, class_name: classAlias(id) }); break;
      case "kv": kv.push({ binding: "kv_" + id, id }); break;
      case "r2": buckets.push({ binding: "r2_" + id, bucket_name: resourceName(id) }); break;
      case "d1": databases.push({ binding: "d1_" + id, database_id: id }); break;
      case "queue": break; // Only drained brokers are eligible.
      default: throw new Error("Unsupported native resource");
    }
  }
  return {
    name: workerName(deployment.app), durable_objects: { bindings: objects },
    migrations: [{ tag: "retained-resources", new_sqlite_classes: objects.map(o => o.class_name).sort() }],
    kv_namespaces: kv, r2_buckets: buckets, d1_databases: databases,
  };
}

// celld v0.6.1 crates/celld/engine_api.rs defines three shared namespace
// keys. Built-ins sometimes have no persisted actor_name, so resolve their
// exact IDs from the retained ledger instead of guessing from table names.
export function nativeCellIds(resources: ResourceLedger): Map<string, string> {
  const identities = new Map<string, string>();
  function add(kind: string, cls: string, name: string) {
    const id = celldId("cells:v1:" + kind + ":" + cls, name);
    identities.set(cls + ":" + id, name);
  }
  for (const { type, id } of Object.values(resources)) {
    if (type === "d1") add("d1", "__D1Database", id);
    if (type === "kv") add("kv", "__KvNamespace", id + "/0");
    if (type === "queue") add("queue", "__Queue", resourceName(id));
  }
  return identities;
}

export function splitNativeCells(source: CelldCell[], resources: ResourceLedger) {
  const names = nativeCellIds(resources);
  const classes = new Set(Object.values(resources).filter(r => r.type === "durable-object").map(r => classAlias(r.id)));
  const cells: CelldCell[] = [], kv: CelldCell[] = [];
  for (const cell of source) {
    if (classes.has(cell.className)) {
      if (cell.name === undefined) throw new Error("Cannot migrate an unnamed native Durable Object. Retain the celld store.");
      cells.push(cell);
      continue;
    }
    const name = names.get(cell.className + ":" + cell.id);
    if (!name || (cell.name !== undefined && cell.name !== name) || cell.facets.length) {
      throw new Error("Native cell identity does not match the resource ledger: " + cell.className);
    }
    if (cell.className === "__D1Database") cells.push({ ...cell, name });
    else if (cell.className === "__KvNamespace") kv.push({ ...cell, name });
    else if (cell.className === "__Queue") {
      // Re-enqueueing would silently change IDs, attempts, deadlines and leases.
      const db = snapshot(cell.sqlitePath);
      try {
        if (db.query("select 1 from __queue_messages limit 1").get()) {
          throw new Error("Drain pending native queue messages in celld before migrating.");
        }
      } finally { db.close(); }
    } else throw new Error("Unrecognized native service cell");
  }
  return { cells, kv };
}

async function newFile(path: string, body: string | Uint8Array) {
  await writeFile(path, body, { mode: 0o600, flag: "wx" });
}

async function regularFile(path: string) {
  if (!(await lstat(path)).isFile()) throw new Error("Expected regular operator file: " + path);
  return readFile(path);
}

async function privateDir(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new Error("Expected regular operator directory: " + path);
  return readdir(path);
}

async function migrateApp(
  dir: string, out: string, scratch: string, executable: string,
  validate: (value: unknown) => NativeDeployment, facetNames: string[], mappings: Map<string, string>,
) {
  const app = basename(dir);
  if ((await privateDir(dir)).includes("runtime.pid")) throw new Error("Stop the native operator cleanly before converting " + app);
  const journalBytes = await regularFile(join(dir, "deployment.json"));
  const journal: Journal = JSON.parse(journalBytes.toString());
  const active = journal.active;
  if (!active || journal.desired || active.app !== app || !isDeepStrictEqual(journal.resources, active.resources)) {
    throw new Error("Reconcile unfinished native deployments on celld before converting " + app);
  }
  if (!active.secretFile.endsWith(".json") || !uuid.test(active.secretFile.slice(0, -5))) throw new Error("Invalid native secret file");
  await privateDir(join(dir, "secrets"));
  const secrets = await regularFile(join(dir, "secrets", active.secretFile));
  const deployment = validate({ ...active, secrets: JSON.parse(secrets.toString()) });
  const config = nativeImportConfig(deployment);
  const dataDir = join(out, "project", ".workerd");
  const source = join(dir, "project", ".celld", "dev", "objects.sqlite3");
  const before = await lstat(source, { bigint: true });
  if (!before.isFile() || !before.size) throw new Error("Invalid native object store");
  const store = await readCelldStore({ source, stage: scratch, facetNames });
  try {
    const actors = store.cells.filter(cell => !cell.className.startsWith("__"));
    const names: Record<string, string> = {};
    for (const cell of actors) {
      const key = cell.className + ":" + cell.id;
      if (mappings.has(key)) {
        names[key] = mappings.get(key)!;
        mappings.delete(key);
      }
    }
    // Bind names to this app's exact original Worker/alias pair. A supplied
    // name can recover a missing actor_name, but cannot move data to a new ID.
    resolveCelldNames(actors, config, names);
    const { cells, kv } = splitNativeCells(store.cells, journal.resources);
    const counts = await importWorkerdStore({
      project: scratch, dataDir, executable, config, cells, blobs: store.blobs,
    });
    const keys = await importHostKv({
      project: scratch, dataDir, executable, config, cells: kv, readKvBlob: store.readKvBlob,
    });
    const after = await lstat(source, { bigint: true });
    if (before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) {
      throw new Error("The native celld source changed during migration");
    }
    const receipt = { version: 1, app, revision: active.revision.id, source: String(before.size) + ":" + before.mtimeNs, counts, keys };
    await newFile(join(dataDir, "artifacts-migration.json"), JSON.stringify(receipt));
  } finally { store.close(); }

  // Recreate launch metadata from the journal on next start. In particular,
  // never copy runtime.pid, launch.json, generated modules or an old listener.
  await newFile(join(out, "deployment.json"), journalBytes);
  await mkdir(join(out, "secrets"), { mode: 0o700 });
  await newFile(join(out, "secrets", active.secretFile), secrets);
  await mkdir(join(out, "revisions"), { mode: 0o700 });
  const revisions = await privateDir(join(dir, "revisions"));
  if (!revisions.includes(active.revision.id + ".json")) throw new Error("Missing active native revision");
  for (const name of revisions) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error("Unexpected file in native revisions");
    const bytes = await regularFile(join(dir, "revisions", name));
    const saved = JSON.parse(bytes.toString());
    if (saved.id !== name.slice(0, -5) || (saved.id === active.revision.id && !isDeepStrictEqual(saved, active.revision))) {
      throw new Error("Inconsistent native revision");
    }
    await newFile(join(out, "revisions", name), bytes);
  }
}

async function requireAbsent(path: string) {
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw new Error("Choose a new, nonexistent native operator root");
}

/** Publish all apps together. The old operator root stays usable for rollback. */
export async function migrateNativeOperator(
  source: string, target: string, binary: string | undefined,
  validate: (value: unknown) => NativeDeployment, facetNames: string[] = [], names: Record<string, string> = {},
) {
  if (!names || typeof names !== "object" || Array.isArray(names) || Object.values(names).some(v => typeof v !== "string")) {
    throw new Error("Expected a JSON object mapping native Durable Object IDs to names");
  }
  const mappings = new Map(Object.entries(names));
  const root = await realpath(source);
  const dest = join(await realpath(dirname(resolve(target))), basename(resolve(target)));
  if (dest === root || dest.startsWith(root + sep)) throw new Error("Choose a new operator root outside the source");
  await requireAbsent(dest);
  const lock = new Database(join(root, "operator-lock.sqlite"), { create: false, readwrite: true });
  try {
    lock.exec("pragma busy_timeout = 0; begin exclusive");
    const apps = await privateDir(join(root, "apps"));
    if (!apps.length || apps.some(app => !uuid.test(app))) throw new Error("Expected an existing native operator root with app UUIDs");
    const stage = await mkdtemp(join(dirname(dest), ".native-import-"));
    try {
      const executable = binary ? resolve(binary) : await ensureWorkerdRuntime({ dataRoot: join(stage, "runtime") });
      const scratch = join(stage, "scratch");
      await mkdir(scratch, { mode: 0o700 });
      await mkdir(join(stage, "apps"), { mode: 0o700 });
      for (const app of apps) {
        await migrateApp(join(root, "apps", app), join(stage, "apps", app), scratch, executable, validate, facetNames, mappings);
      }
      if (mappings.size) throw new Error("Unrecognized native name mapping");
      await rm(scratch, { recursive: true });
      await newFile(join(stage, "runtime.json"), JSON.stringify({ runtime: "workerd" }));
      await requireAbsent(dest);
      await rename(stage, dest);
      return apps.length;
    } catch (error) {
      await rm(stage, { recursive: true, force: true });
      throw error;
    }
  } finally { lock.close(); }
}
