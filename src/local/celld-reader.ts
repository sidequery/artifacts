import { Buffer } from "node:buffer";
import { constants, Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseFrame, restoreCelldStream } from "./celld-reader-ltx";

export type CelldCell = {
  className: string;
  id: string;
  name?: string;
  sqlitePath: string;
  facets: Array<{ name: string; sqlitePath: string }>;
};
export type CelldBlob = {
  bucket: string;
  key: string;
  body: Uint8Array;
  uploaded?: number;
  httpMetadata: Record<string, string>;
  customMetadata: Record<string, string>;
};

function immutable(path: string) {
  // The caller holds the host's exclusive migration lock. Never create a
  // journal, checkpoint the source, or silently ignore an unflushed WAL.
  for (const suffix of ["-wal", "-journal"]) {
    if (statSync(path + suffix, { throwIfNoEntry: false })?.size) {
      throw new Error(`Uncheckpointed celld database (${suffix}). Stop the source cleanly before migrating.`);
    }
  }
  const db = new Database(pathToFileURL(path).href + "?mode=ro&immutable=1", constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_READONLY);
  try {
    db.exec("pragma trusted_schema = off; pragma temp_store = memory;");
    const result = db.query<{ integrity_check: string }, []>("pragma integrity_check(1)").get();
    if (result?.integrity_check !== "ok") throw new Error(`SQLite integrity check failed for ${path}`);
    return db;
  } catch (error) { db.close(); throw error; }
}

type ObjectRow = { key: string; body: Uint8Array; attributes: string; modified_ms?: number };
type StoredAttribute = { kind: string; name?: string; value: string };
type Envelope = { custom?: Record<string, string>; http?: { cacheExpiry?: number }; checksums?: Record<string, string> };

// v0.6.1 bucket.rs stores an empty key segment as a lone "%". R2 stores
// case-sensitive custom metadata inside the celld-r2 envelope. The actual
// content headers in the object store override the envelope's copy.
function decodeBlob(row: ObjectRow): CelldBlob {
  const [, bucket, ...parts] = row.key.split("/").map(part => part === "%" ? "" : decodeURIComponent(part));
  if (!bucket || !parts.length) throw new Error("Invalid celld R2 object key");
  const httpMetadata: Record<string, string> = Object.create(null);
  const metadata: Record<string, string> = Object.create(null);
  for (const attribute of JSON.parse(row.attributes) as StoredAttribute[]) {
    if (typeof attribute.value !== "string") throw new Error("Invalid celld R2 metadata value");
    if (attribute.kind === "metadata" && typeof attribute.name === "string") {
      metadata[attribute.name] = attribute.value;
    } else if (["content-type", "content-language", "content-disposition", "content-encoding", "cache-control"].includes(attribute.kind)) {
      httpMetadata[attribute.kind.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = attribute.value;
    } else if (attribute.kind !== "storage-class") throw new Error("Unknown celld R2 attribute");
  }
  const envelope: Envelope | undefined = metadata["celld-r2"] === undefined ? undefined : JSON.parse(metadata["celld-r2"]);
  const customMetadata = envelope ? envelope.custom ?? {} : metadata;
  if (typeof customMetadata !== "object" || Array.isArray(customMetadata) || Object.values(customMetadata).some(value => typeof value !== "string")) {
    throw new Error("Invalid celld R2 custom metadata");
  }
  const expiry = envelope?.http?.cacheExpiry;
  if (expiry !== undefined) httpMetadata.cacheExpiry = new Date(expiry).toISOString();
  for (const [algorithm, hash] of Object.entries(envelope?.checksums ?? {})) {
    if (!["md5", "sha1", "sha256", "sha384", "sha512"].includes(algorithm) ||
        createHash(algorithm).update(row.body).digest("hex") !== hash) throw new Error("celld R2 object checksum mismatch");
  }
  // celld reports the backing store's last-modified time as R2 uploaded.
  const uploaded = row.modified_ms;
  if (uploaded != null && (!Number.isSafeInteger(uploaded) || !Number.isFinite(new Date(uploaded).getTime()))) {
    throw new Error("Invalid celld R2 upload time");
  }
  return { bucket, key: parts.join("/"), body: row.body, httpMetadata, customMetadata,
    ...(uploaded == null ? {} : { uploaded }) };
}

function facetId(name: string) { return createHash("sha256").update(name).digest("hex").slice(0, 32); }

// A drained fleet can retain redundant node bundles until the next GC.
// Refuse undrained rows: applying them without the source's recovery protocol
// could include writes by a fenced node. See crates/ltx/src/bundle.rs.
function checkBundles(db: Database, streams: Map<string, ReturnType<typeof parseFrame>[]>, retired: Map<string, number>) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const { body } of db.query<{ body: Uint8Array }, []>("select body from objects where key glob 'log/*/bundle/*'").iterate()) {
    const data = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (data.length < 8 || data.toString("utf8", data.length - 4) !== "CLB1") throw new Error("Invalid celld node bundle");
    const end = data.length - 8;
    const start = end - data.readUInt32LE(end);
    if (start < 0) throw new Error("Truncated celld node bundle");
    let offset = start, bodyEnd = 0;
    while (offset < end) {
      const size = data.readUInt16LE(offset);
      offset += 2;
      if (!size || offset + size + 32 > end) throw new Error("Invalid celld bundle row");
      const scope = decoder.decode(data.subarray(offset, offset + size));
      offset += size;
      const epoch = data.readBigUInt64LE(offset), txid = data.readBigUInt64LE(offset + 8);
      const pos = Number(data.readBigUInt64LE(offset + 16)), length = Number(data.readBigUInt64LE(offset + 24));
      if (pos !== bodyEnd || !length || pos + length > start) throw new Error("Invalid celld bundle offsets");
      bodyEnd = pos + length;
      offset += 32;
      if (epoch < BigInt(retired.get(scope) ?? 0)) continue;
      if (!streams.get(scope)?.some(frame => frame.epoch === epoch && frame.first <= txid && frame.last >= txid)) {
        throw new Error("Undrained celld node bundle. Recover and cleanly stop the celld fleet before migrating.");
      }
    }
    if (start !== bodyEnd) throw new Error("Unindexed celld bundle bytes");
  }
}

export async function readCelldStore({ source, stage, facetNames = [] }: {
  source: string; stage: string; facetNames?: string[];
}) {
  const dir = mkdtempSync(join(stage, "celld-"));
  let index: Database | undefined;
  const close = () => {
    try { index?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  try {
    const db = index = immutable(source);
    const get = db.query<{ body: Uint8Array }, [string]>("select body from objects where key = ?");
    const load = (key: string) => {
      const row = get.get(key);
      if (!row) throw new Error("Missing celld object");
      return row.body;
    };
    const streams = new Map<string, ReturnType<typeof parseFrame>[]>();
    const retired = new Map<string, number>();
    for (const { key } of db.query<{ key: string }, []>("select key from objects where key glob 'cells/*' order by key").iterate()) {
      if (key.endsWith("/own.json")) continue;
      const match = /^cells\/([\w.$-]+:[\w.:$-]+(?:\/facets\/[a-f0-9]{32})?)\/ltx\/(.+)$/.exec(key);
      if (!match) throw new Error(`Unsupported celld stream: ${key}`);
      const [, scope, suffix] = match;
      if (suffix === "retired.json") {
        const mark = JSON.parse(new TextDecoder().decode(load(key))).retired_below;
        if (!Number.isSafeInteger(mark) || mark < 0) throw new Error("Invalid retired epoch mark");
        retired.set(scope, mark);
        continue;
      }
      if (!streams.has(scope)) streams.set(scope, []);
      streams.get(scope)!.push(parseFrame(key));
    }
    for (const [scope, mark] of retired) {
      const remaining = streams.get(scope)?.filter(frame => frame.epoch >= BigInt(mark));
      if (!remaining?.length) throw new Error("Missing celld history above retired epoch");
      streams.set(scope, remaining);
    }
    checkBundles(db, streams, retired);
    // Use only generated paths. Actor names and IDs must never be path fragments.
    let next = 0;
    const newPath = () => join(dir, `${next++}.sqlite`);
    const cells = new Map<string, CelldCell>();
    const known = new Map(["canvas", "script", ...facetNames].map(name => [facetId(name), name]));
    for (const [scope, frames] of streams) {
      if (scope.includes("/facets/")) continue;
      const at = scope.indexOf(":");
      const cell: CelldCell = { className: scope.slice(0, at), id: scope.slice(at + 1), sqlitePath: newPath(), facets: [] };
      restoreCelldStream(cell.sqlitePath, frames, load);
      const root = immutable(cell.sqlitePath);
      try {
        const names = root.query<{ scope: string; actor_name: string | null }, []>("select scope, actor_name from _cf_METADATA").all();
        if (names.length > 1 || names.some(row => row.scope !== scope)) throw new Error("Conflicting celld actor identities");
        if (names[0]?.actor_name != null) cell.name = names[0].actor_name;
        // Pre-stream facets survive in a root row until their own stream exists.
        for (const row of root.query<{ path: string; image: Uint8Array }, []>("select path, image from _cf_FACETS").iterate()) {
          const path = JSON.parse(row.path);
          if (!Array.isArray(path) || path.length !== 1 || typeof path[0] !== "string") throw new Error("Unsupported nested facet");
          const name = path[0], hash = facetId(name);
          known.set(hash, name);
          if (streams.has(`${scope}/facets/${hash}`)) continue;
          const sqlitePath = newPath();
          writeFileSync(sqlitePath, row.image, { flag: "wx", mode: 0o600 });
          immutable(sqlitePath).close();
          cell.facets.push({ name, sqlitePath });
        }
      } finally { root.close(); }
      cells.set(scope, cell);
    }
    for (const [scope, frames] of streams) {
      const [root, hash] = scope.split("/facets/");
      if (!hash) continue;
      const name = known.get(hash);
      if (name === undefined) throw new Error(`Unrecognized celld facet ${hash}. Supply its original name before migrating.`);
      const cell = cells.get(root);
      if (!cell) throw new Error("Missing celld facet parent");
      const sqlitePath = newPath();
      restoreCelldStream(sqlitePath, frames, load);
      immutable(sqlitePath).close();
      cell.facets.push({ name, sqlitePath });
    }
    function* blobs(buckets?: ReadonlySet<string>): IterableIterator<CelldBlob> {
      const hasTime = db.query("select 1 from pragma_table_info('objects') where name='modified_ms'").get();
      const columns = "select key, body, attributes" + (hasTime ? ", modified_ms" : "") + " from objects";
      const fetch = db.query<ObjectRow, [string]>(columns + " where key = ?");
      // Match decoded bucket names before loading bodies, including escaped keys.
      for (const { key } of db.query<{ key: string }, []>("select key from objects where key glob 'r2/*' order by key").iterate()) {
        if (!buckets || buckets.has(decodeURIComponent(key.split("/", 3)[1]))) yield decodeBlob(fetch.get(key)!);
      }
    }
    function readKvBlob(path: string) {
      if (!/^kv\/blobs(?:-v2)?\//.test(path)) throw new Error("Invalid celld KV blob path");
      return get.get(path)?.body;
    }
    return { cells: [...cells.values()], blobs, readKvBlob, close };
  } catch (error) { close(); throw error; }
}
