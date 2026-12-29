import { constants, Database } from "bun:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { CelldBlob, CelldCell } from "../../src/local/celld-reader";
import { launchMaintenance, transferBlob, type Maintenance } from "../../src/local/workerd-import";
import { kvWorkerSource, transferCellKV } from "./cluster-kv";
import { kvEntries, nativeKvHandler, transferKv } from "./operator-migration";

// Cluster storage is authoritative in the bucket. Copying local workerd
// databases into --data-dir would make an apparently successful, empty fleet.
// Only the generated maintenance classes and these handlers are executed.
export const clusterHandlers = `
${kvWorkerSource}
${nativeKvHandler}
function fromWire(value) {
  return value && typeof value === 'object'
    ? Uint8Array.from(atob(value.bytes), c => c.charCodeAt(0)).buffer : value;
}
function toWire(value) {
  if (!(value instanceof ArrayBuffer || Array.isArray(value))) return value;
  const data = new Uint8Array(value);
  let str = "";
  for (let i=0; i<data.length; i+=8192) str += String.fromCharCode(...data.subarray(i,i+8192));
  return { bytes: btoa(str) };
}
function encodeRows(rows) {
  return rows.map(row => Object.keys(row).map(k => toWire(row[k])));
}
async function handleCell(cell, request) {
  const msg = await request.json();
  const storage = cell.ctx.storage;
  if (msg.op === "kv") return Response.json(await transferKV(storage, msg));
  if (msg.op === "alarm") {
    await storage.setAlarm(msg.at);
    return Response.json(await storage.getAlarm());
  }
  if (msg.op === "batch") {
    storage.transactionSync(() => {
      for (const stmt of msg.stmts) storage.sql.exec(stmt.sql, ...stmt.args.map(fromWire)).toArray();
    });
    return Response.json(true);
  }
  if (msg.op === "read") return Response.json(encodeRows(storage.sql.exec(msg.sql).toArray()));
  return new Response(null,{status:400});
}
async function handleExtra(request, env) {
  const u = new URL(request.url);
  if (u.pathname === "/kv") return handleNativeKv(request, env);
  if (u.pathname !== "/d1") return new Response(null,{status:404});
  const d1=env[u.searchParams.get("binding")];
  const msg=await request.json();
  if (msg.op === "batch") {
    await d1.batch(msg.stmts.map(s => {
      const stmt = d1.prepare(s.sql);
      return s.args.length ? stmt.bind(...s.args.map(fromWire)) : stmt;
    }));
    return Response.json(true);
  }
  if (msg.op === "read") return Response.json(encodeRows((await d1.prepare(msg.sql).all()).results));
  return new Response(null,{status:400});
}
`;

type RequestFn = (msg: Record<string, unknown>) => Promise<unknown>;
type Value = string | number | null | { bytes: string };
type Statement = { sql: string; args: Value[] };
type Definition = { type: string; name: string; tbl_name: string; sql: string };
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const internal = (name: string) => /^(?:_cf_|sqlite_)|^_litestream_(?:seq|lock)$/i.test(name);

function requestAt(service: Maintenance, path: string): RequestFn {
  return async (msg) => {
    const response = await service.call(path, { method: "POST", body: JSON.stringify(msg) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`workerd cluster import failed during ${msg.op} (HTTP ${response.status})`);
    }
    return response.json();
  };
}

function schema(db: Database) {
  const definitions = db
    .query<Definition, []>("select type,name,tbl_name,sql from sqlite_schema where sql is not null order by rowid")
    .all()
    .filter((d) => !internal(d.tbl_name) && !internal(d.name));
  const tables = definitions.filter((d) => d.type === "table");
  if (tables.some((d) => /^create\s+virtual\s+table/i.test(d.sql))) {
    throw new Error("A virtual table requires an explicit application export before cluster migration");
  }
  const parents = new Map(
    tables.map(({ name }) => [
      name.toLowerCase(),
      db
        .query<{ table: string }, []>(`pragma foreign_key_list(${quote(name)})`)
        .all()
        .map((f) => f.table.toLowerCase())
        .filter((t) => t !== name.toLowerCase()),
    ]),
  );
  // Establish parent rows before children. Triggers are created only after
  // copying data, so the migration never replays application side effects.
  const ordered: Definition[] = [];
  while (parents.size) {
    const next = tables.find((d) => parents.get(d.name.toLowerCase())?.every((name) => !parents.has(name)));
    if (!next) throw new Error("Circular SQL foreign keys require an application export before cluster migration");
    parents.delete(next.name.toLowerCase());
    ordered.push(next);
  }
  return {
    tables: ordered,
    indexes: definitions.filter((d) => d.type === "index"),
    rest: definitions.filter((d) => d.type === "view" || d.type === "trigger"),
  };
}

async function batch(send: RequestFn, stmts: Statement[]) {
  if (stmts.length && (await send({ op: "batch", stmts })) !== true)
    throw new Error("Cluster SQL batch was not acknowledged");
}
function wireValue(v: unknown): Value {
  if (v instanceof Uint8Array) return { bytes: Buffer.from(v).toString("base64") };
  if (v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) return v;
  throw new Error("Cannot transfer non-finite SQLite data");
}

// String tags distinguish integers from real numbers without converting
// signed 64-bit values to JS numbers. The same projection verifies each page.
async function table(db: Database, name: string, send: RequestFn) {
  const q = quote(name);
  const columns = db.query<{ name: string; hidden: number; pk: number }, []>(`pragma table_xinfo(${q})`).all();
  const keys = columns
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  const without = db
    .query<{ wr: number }, [string]>("select wr from pragma_table_list where schema='main' and name=?")
    .get(name)?.wr;
  const names = columns.filter((c) => !c.hidden).map((c) => c.name);
  if (!without) {
    const rowid = ["rowid", "oid", "_rowid_"].find((k) => !columns.some((c) => c.name.toLowerCase() === k));
    if (!rowid) throw new Error("All SQLite rowid aliases are shadowed");
    names.unshift(rowid);
    keys.splice(0, keys.length, rowid);
  }
  if (!keys.length || !names.length) throw new Error("Cannot determine SQLite row identity");
  const projection = names.map((name, i) => {
    const col = quote(name);
    return `case typeof(${col}) when 'integer' then 'i'||${col} when 'text' then 's'||${col} else ${col} end as v${i}`;
  });
  const query = `select ${projection.join(",")} from ${q} order by `;
  const read = query + keys.map(quote).join(",");
  const tail = query + keys.map((key) => quote(key) + " desc").join(",");
  const insert = `insert into ${q} (${names.map(quote).join(",")}) values `;
  let pending: Value[][] = [],
    size = 0,
    count = 0;
  const flush = async () => {
    if (!pending.length) return;
    await batch(
      send,
      pending.map((row) => {
        const placeholders = row.map((v) =>
          typeof v === "string" && v.startsWith("i")
            ? "cast(? as integer)"
            : typeof v === "number"
              ? "cast(? as real)"
              : "?",
        );
        return {
          sql: insert + "(" + placeholders.join(",") + ")",
          args: row.map((v) => (typeof v === "string" ? v.slice(1) : v)),
        };
      }),
    );
    const got = await send({ op: "read", sql: `${tail} limit ${pending.length}` });
    if (!isDeepStrictEqual(got, pending.reverse())) throw new Error("Cluster SQL row verification failed");
    count += pending.length;
    pending = [];
    size = 0;
  };
  for (const row of db.query<Record<string, unknown>, []>(read).iterate()) {
    const values = names.map((_, i) => wireValue(row["v" + i]));
    pending.push(values);
    size += JSON.stringify(values).length;
    if (pending.length >= 64 || size >= 512 * 1024) await flush();
  }
  await flush();
  if (!isDeepStrictEqual(await send({ op: "read", sql: `select count(*) as n from ${q}` }), [[count]])) {
    throw new Error("Cluster SQL row counts differ");
  }
  return count;
}

export async function transferClusterSql(db: Database, send: RequestFn) {
  const { tables, indexes, rest } = schema(db);
  let rows = 0;
  for (const d of [...tables, ...indexes]) await batch(send, [{ sql: d.sql, args: [] }]);
  for (const d of tables) rows += await table(db, d.name, send);
  if (db.query("select 1 from sqlite_schema where name='sqlite_sequence'").get()) {
    await batch(send, [{ sql: "delete from sqlite_sequence", args: [] }]);
    rows += await table(db, "sqlite_sequence", send);
  }
  for (const d of rest) await batch(send, [{ sql: d.sql, args: [] }]);
  if (!isDeepStrictEqual(await send({ op: "read", sql: "pragma foreign_key_check" }), [])) {
    throw new Error("Foreign key verification failed in new cluster");
  }
  return rows;
}

function openSnapshot(path: string) {
  const db = new Database(
    pathToFileURL(path).href + "?mode=ro&immutable=1",
    constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_READONLY,
  );
  db.exec("pragma trusted_schema = off; pragma temp_store = memory;");
  return db;
}

// Do not reserve the destination until the source schema and recovery model
// have been checked. Some app-specific SQL features require a logical export.
export function checkClusterSource(cells: CelldCell[]) {
  for (const cell of cells)
    for (const part of [cell, ...cell.facets]) {
      const db = openSnapshot(part.sqlitePath);
      try {
        schema(db);
        const system = db
          .query<{ name: string }, []>("select name from sqlite_schema where type='table' and lower(name) glob '_cf_*'")
          .all();
        if (
          system.some(({ name }) => !["_cf_KV", "_cf_METADATA", "_cf_FACETS", "_cf_WAKE", "_cf_ALARM"].includes(name))
        ) {
          throw new Error("Unknown internal celld table");
        }
        if (system.some((t) => t.name === "_cf_KV") && db.query("select 1 from _cf_KV limit 1").get()) {
          if (cell.className === "__D1Database") throw new Error("Unexpected D1 KV data");
          if (!Bun.which("node")) throw new Error("Node.js is required to decode celld Durable Object KV data");
        }
        if (db.query("pragma foreign_key_check").get()) throw new Error("Invalid source foreign key");
      } finally {
        db.close();
      }
    }
}

export async function transferCluster(options: {
  config: Record<string, any>;
  executable: string;
  project: string;
  dataDir: string;
  clusterBucket: string;
  cells: CelldCell[];
  blobs: () => Iterable<CelldBlob>;
  kv: CelldCell[];
  readKvBlob: (path: string) => Uint8Array | undefined;
}) {
  const { config } = options;
  const service = await launchMaintenance({ ...options, workerExtra: clusterHandlers });
  const counts = { cells: 0, facets: 0, blobs: 0, kv: 0, rows: 0, alarms: 0 };
  const fileIds = new Map<string, string>();
  const alarms: { send: RequestFn; at: number }[] = [];
  const seen = new Set<string>();
  try {
    for (const cell of options.cells) {
      if (typeof cell.name !== "string") throw new Error("Cannot migrate unnamed celld objects into a workerd cluster");
      const p = new URLSearchParams({ class: cell.className, name: cell.name });
      const d1 = cell.className === "__D1Database";
      let path = "/cells?" + p;
      if (d1) {
        const binding = config.d1_databases?.find(
          (b: any) => (b.preview_database_id ?? b.database_id ?? b.binding) === cell.name,
        )?.binding;
        if (!binding || cell.facets.length) throw new Error("D1 namespace mismatch during cluster import");
        path = "/d1?" + new URLSearchParams({ binding });
      }
      if (seen.has(path)) throw new Error("Duplicate target object");
      seen.add(path);
      if (cell.className === "CanvasFiles" || cell.className === "ArtifactFiles") {
        const id = await service.call("/id?" + p);
        if (!id.ok) throw new Error("Cannot map file ownership");
        fileIds.set(cell.id, await id.text());
      }
      for (const part of [{ sqlitePath: cell.sqlitePath, name: undefined }, ...cell.facets]) {
        const send = requestAt(
          service,
          path + (part.name === undefined ? "" : "&" + new URLSearchParams({ facet: part.name })),
        );
        const db = openSnapshot(part.sqlitePath);
        try {
          counts.rows += await transferClusterSql(db, send);
          if (!d1) counts.kv += await transferCellKV(db, send);
          const scheduled = db.query("select 1 from sqlite_schema where type='table' and name='_cf_ALARM'").get()
            ? db.query<{ at_ms: number }, []>("select at_ms from _cf_ALARM where at_ms is not null").all()
            : [];
          if (scheduled.length > 1) throw new Error("Unexpected alarm scopes");
          for (const row of scheduled) {
            if (
              d1 ||
              part.name !== undefined ||
              !Number.isSafeInteger(row.at_ms) ||
              row.at_ms < 0 ||
              row.at_ms > 9223372036854
            )
              throw new Error("Unsupported source alarm");
            alarms.push({ send, at: row.at_ms });
          }
        } finally {
          db.close();
        }
        if (part.name !== undefined) counts.facets++;
      }
      counts.cells++;
    }
    for (const cell of options.kv) {
      for (const entry of kvEntries(cell, options.readKvBlob)) {
        await transferKv(service, entry);
        counts.kv++;
      }
    }
    for (const blob of options.blobs()) {
      const isCanvas = config.r2_buckets?.some(
        (b: any) => b.binding === "FILES" && (b.bucket_name ?? b.binding) === blob.bucket,
      );
      const key = isCanvas
        ? blob.key.replace(/^canvases\/([0-9a-f]{64})\//, (prefix, id) => {
            if (!fileIds.has(id)) {
              throw new Error("No file owner for uploaded body");
            }
            return "canvases/" + fileIds.get(id) + "/";
          })
        : blob.key;
      await transferBlob(service, { ...blob, key }, key !== blob.key);
      counts.blobs++;
    }
    for (const { send, at } of alarms) {
      // Maintenance cannot dispatch app code. Due alarms fire on the first
      // normal activation, with the source schedule retained in DO storage.
      const due = Math.max(at, Date.now() + 60000);
      if ((await send({ op: "alarm", at: due })) !== due) throw new Error("Cluster alarm verification failed");
      counts.alarms++;
    }
    return counts;
  } finally {
    await service.stop();
  }
}
