import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchMaintenance } from "../../src/local/workerd-import";
import { ensureWorkerdRuntime } from "../../src/local/workerd-runtime";
import { kvWorkerSource, transferCellKV } from "./cluster-kv";

function sourceCell() {
  const db = new Database(":memory:");
  db.exec("create table _cf_KV(scope text, k text, v blob, primary key(scope, k))");
  return db;
}

const workerExtra = kvWorkerSource + `
async function handleCell(cell, request) {
  const storage = cell.ctx.storage;
  if (request.method === "POST") {
    try { return Response.json(await transferKV(storage, await request.json())); }
    catch { return Response.json(false); }
  }
  const v = await storage.get("structured");
  return Response.json({
    legacy: await storage.get("legacy"),
    cycle: v.self === v,
    shared: v.bytes.buffer === v.view.buffer && v.view.byteOffset === 1,
    bytes: Array.from(v.view),
    sparse: v.array.length === 5 && !(1 in v.array) && (2 in v.array) && v.array[2] === undefined,
    map: v.map.get(v).has(42n),
    date: v.date.toISOString(),
    number: Object.is(v.n, -0) && Number.isNaN(v.nan) && v.infinity === Infinity,
    own: Object.hasOwn(v, "__proto__") && v.__proto__.ok && !({}).ok,
  });
}`;

test.skipIf(process.env.WORKERD_INTEGRATION !== "1")("cluster KV transfer through a real maintenance Worker preserves object graphs and fails closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "artifacts-cluster-kv-"));
  const db = sourceCell();
  try {
    const node = Bun.which("node");
    if (!node) throw new Error("Node.js required for V8 fixture");
    // Use the raw serializer like celld, not Node's custom Buffer encoding.
    const fixture = Bun.spawnSync([node, "--input-type=module", "-e", `
      import { Serializer } from "node:v8";
      const bytes = new Uint8Array([0, 255, 1, 2]);
      const v = { bytes, view: bytes.subarray(1,3), array: new Array(5), n: -0,
        nan: NaN, infinity: Infinity, date: new Date(0), ["__proto__"]: { ok: true } };
      v.self = v; v.array[2] = undefined; v.map = new Map([[v, new Set([42n])]]);
      const s = new Serializer(); s.writeHeader(); s.writeValue(v);
      const data = s.releaseBuffer();
      if (data[1] === 16) data[1] = 15;
      process.stdout.write(data);
    `], { env: {} });
    expect(fixture.exitCode).toBe(0);
    const insert = db.query("insert into _cf_KV values ('scope', ?, ?)");
    insert.run("legacy", '{\n"label":"café","on":true\n}');
    insert.run("structured", fixture.stdout);

    const options = {
      project: join(dir, "maintenance"), dataDir: join(dir, "state"), workerExtra,
      executable: process.env.WORKERD_BIN ?? await ensureWorkerdRuntime({ dataRoot: join(import.meta.dir, "../../.artifacts/test-runtimes") }),
      config: { name: "cluster-kv", durable_objects: { bindings: [{ name: "KV", class_name: "TestCell" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["TestCell"] }] },
    };
    const path = "/cells?class=TestCell&name=one";
    const service = await launchMaintenance(options);
    try {
      const send = async (msg: Record<string, unknown>, dest = path) =>
        (await service.call(dest, { method: "POST", body: JSON.stringify(msg) })).json();
      expect(await transferCellKV(db, send)).toBe(2);
      await expect(transferCellKV(db, send)).rejects.toThrow("destination KV");
      db.exec("delete from _cf_KV");
      insert.run("opaque", new Uint8Array([1, 255, 15, 84]));
      await expect(transferCellKV(db, msg => send(msg, path + "other"))).rejects.toThrow("Unsupported or corrupt");
    } finally { await service.stop(); }

    const reopened = await launchMaintenance(options);
    try {
      expect(await (await reopened.call(path)).json() as Record<string, unknown>).toEqual({
        legacy: { label: "café", on: true }, cycle: true, shared: true,
        bytes: [255, 1], sparse: true, map: true, date: "1970-01-01T00:00:00.000Z",
        number: true, own: true,
      });
    } finally { await reopened.stop(); }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
