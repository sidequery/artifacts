import { constants, Database } from "bun:sqlite";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { CelldCell } from "./celld-reader";
import { celldId } from "./host-state";
import { launchMaintenance, type Maintenance } from "./workerd-import";

// celld 0.6.1 crates/logic/kv.rs uses one shard named "<namespace>/0".
// The API binding may change between installs. Only the namespace ID
// participates in the original cell identity and in workerd storage.
const namespaceKey = "cells:v1:kv:__KvNamespace";
const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9_.:$-]{1,255}$/.test(id) && id !== "." && id !== "..";

// Keep the ledger-based native Worker alias. String IDs may contain
// punctuation, so use a distinct prefix and a fixed-size suffix for them.
function alias(id: string) {
  if (!validId(id)) throw new Error("Invalid celld KV namespace ID");
  return /^[a-f0-9]{64}$/.test(id) ? "kv_" + id : "kv_custom_" + celldId(namespaceKey, id + "/0");
}

export function kvMaintenanceBindings(config: Record<string, any>): { binding: string; id: string }[] {
  const namespaces = config.kv_namespaces ?? [];
  if (!Array.isArray(namespaces)) throw new Error("Invalid celld KV namespace declarations");
  const ids = new Set<string>();
  return namespaces.map(({ id }) => {
    if (ids.has(id)) throw new Error("Duplicate celld KV namespace ID");
    ids.add(id);
    return { id, binding: alias(id) };
  });
}

export function resolveCelldKv(cells: CelldCell[], config: Record<string, any>): CelldCell[] {
  const byId = new Map(kvMaintenanceBindings(config).map(({ id }) => {
    const name = id + "/0";
    return [celldId(namespaceKey, name), name] as const;
  }));
  return cells.map(cell => {
    const name = byId.get(cell.id);
    if (!name || cell.className !== "__KvNamespace" || cell.facets.length ||
        (cell.name !== undefined && name !== cell.name)) {
      throw new Error("Unmatched, duplicate or invalid celld KV namespace: " + cell.id);
    }
    byId.delete(cell.id);
    return { ...cell, name };
  });
}

// These are fully recovered LTX snapshots with no live writer or WAL.
// A bare read-only connection can still require a writable SHM on macOS.
function snapshot(path: string) {
  return new Database(pathToFileURL(path).href + "?mode=ro&immutable=1",
    constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_READONLY);
}

type CelldKvRow = {
  name: string; value: Uint8Array | null; blob_id: string | null;
  size: number; metadata: string | null; expires_at: number | null;
};
export type NativeKvEntry = { id: string; key: string; body: Uint8Array; metadata?: unknown; expiration?: number };

export function* kvEntries(cell: CelldCell, readKvBlob: (path: string) => Uint8Array | undefined): IterableIterator<NativeKvEntry> {
  const id = cell.name?.endsWith("/0") ? cell.name.slice(0, -2) : undefined;
  if (cell.className !== "__KvNamespace" || !validId(id) || cell.id !== celldId(namespaceKey, id + "/0")) {
    throw new Error("Invalid celld KV identity");
  }
  const db = snapshot(cell.sqlitePath);
  try {
    const columns = db.query<{ name: string }, []>("pragma table_info(__kv)").all().map(row => row.name);
    const blob = columns.includes("blob_id") ? "blob_id" : "null as blob_id";
    const size = columns.includes("size") ? "size" : "length(value) as size";
    const rows = db.query<CelldKvRow, []>(`select name, value, ${blob}, ${size}, metadata, expires_at from __kv order by name`);
    for (const row of rows.iterate()) {
      if (row.expires_at !== null && row.expires_at <= Date.now()) continue;
      let body = row.value;
      if (row.blob_id !== null) {
        const match = /^(?:v2:(e[1-9][0-9]*):)?([0-9a-f]{64})$/.exec(row.blob_id);
        if (!match || body !== null) throw new Error("Malformed celld KV blob reference");
        const scope = "__KvNamespace:" + cell.id;
        const path = match[1] ? `kv/blobs-v2/${scope}/${match[1]}/${match[2]}` : `kv/blobs/${scope}/${match[2]}`;
        body = readKvBlob(path) ?? null;
        if (!body || createHash("sha256").update(body).digest("hex") !== match[2]) throw new Error("Missing or corrupt celld KV blob");
      }
      if (!body || body.byteLength !== row.size) throw new Error("Invalid celld KV value size");
      yield {
        id, key: row.name, body,
        ...(row.metadata === null ? {} : { metadata: JSON.parse(row.metadata) }),
        ...(row.expires_at === null ? {} : { expiration: Math.floor(row.expires_at / 1000) }),
      };
    }
  } finally { db.close(); }
}

// launchMaintenance supplies the authenticated route and UTF-8 header codec.
export const nativeKvHandler = `
async function handleNativeKv(request, env) {
  const {binding, key, metadata, expiration} = decode(request.headers.get("x-kv"));
  const store = env[binding];
  if (request.method === "POST") {
    if (await store.get(key, "arrayBuffer") !== null) return new Response(null, {status:409});
    await store.put(key, await request.arrayBuffer(), {metadata, expiration});
    return new Response(null, {status:201});
  }
  const saved = await store.getWithMetadata(key, "arrayBuffer");
  if (saved.value === null) return new Response(null, {status:404});
  const page = await store.list({prefix:key,limit:1});
  const info = page.keys[0];
  if (info?.name !== key || info.expiration !== expiration) return new Response(null, {status:409});
  return new Response(saved.value, {headers:{"x-kv-metadata":encode(saved.metadata)}});
}`;

export async function transferKv(service: Maintenance, entry: NativeKvEntry) {
  const { body, id, ...attrs } = entry;
  if (entry.expiration !== undefined) {
    const remaining = entry.expiration - Math.floor(Date.now() / 1000);
    if (remaining <= 0) return false;
    if (remaining < 60) throw new Error("A KV value expires in under a minute. Retry after it expires.");
  }
  const headers = { "x-kv": Buffer.from(JSON.stringify({ ...attrs, binding: alias(id) })).toString("base64") };
  const written = await service.call("/kv", { method: "POST", headers, body: Uint8Array.from(body) });
  await written.body?.cancel();
  if (written.status !== 201) throw new Error("KV import failed");
  const response = await service.call("/kv", { headers });
  if (!response.ok) { await response.body?.cancel(); throw new Error("KV readback failed"); }
  const saved = Buffer.from(await response.arrayBuffer());
  const metadata = JSON.parse(Buffer.from(response.headers.get("x-kv-metadata") ?? "", "base64").toString());
  if (!saved.equals(body) || !isDeepStrictEqual(metadata, entry.metadata ?? null)) throw new Error("KV content or metadata differs");
  return true;
}

// Import after the ordinary DO/D1/R2 stage. No restored application objects,
// aliases, alarms or authored modules participate in this maintenance service.
export async function importHostKv(options: {
  project: string;
  dataDir: string;
  executable: string;
  config: Record<string, any>;
  cells: CelldCell[];
  readKvBlob: (path: string) => Uint8Array | undefined;
  signal?: AbortSignal;
}): Promise<number> {
  const { project, dataDir, executable, config, signal } = options;
  signal?.throwIfAborted();
  const cells = resolveCelldKv(options.cells, config);
  if (!cells.length) return 0;
  const service = await launchMaintenance({
    project, dataDir, executable, signal,
    config: { name: config.name, kv_namespaces: kvMaintenanceBindings(config) },
    workerExtra: nativeKvHandler + "\nconst handleExtra = handleNativeKv;",
  });
  let count = 0;
  try {
    for (const cell of cells) for (const entry of kvEntries(cell, options.readKvBlob)) {
      signal?.throwIfAborted();
      if (await transferKv(service, entry)) count++;
    }
    return count;
  } finally { await service.stop(); }
}
