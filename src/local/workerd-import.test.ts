import { ensureWorkerdRuntime } from "./workerd-runtime";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importWorkerdStore, launchMaintenance } from "./workerd-import";

const scratch: string[] = [];
afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const project = await mkdtemp(join(tmpdir(), "workerd-import-"));
  scratch.push(project);
  return {
    project, dataDir: join(project, "staged"), executable: process.env.WORKERD_BIN ?? "",
    config: {
      name: "migration",
      main: "never-execute.js",
      durable_objects: { bindings: [{ name: "FILES_DO", class_name: "CanvasFiles" }] },
      migrations: [{ tag: "test", new_sqlite_classes: ["CanvasFiles"] }],
      r2_buckets: [{ binding: "FILES", bucket_name: "uploads" }],
      d1_databases: [{ binding: "AUTH_DB", database_id: "accounts" }],
    },
  };
}

test("import cannot overlay a nonempty destination, even on an empty source", async () => {
  const options = await fixture();
  const path = join(options.project, "prior");
  await writeFile(path, "unchanged");
  await expect(importWorkerdStore({
    ...options, dataDir: options.project, cells: [], blobs: () => [],
  })).rejects.toThrow("must be empty");
  expect(await readFile(path, "utf8")).toBe("unchanged");
});

test.skipIf(process.env.WORKERD_INTEGRATION !== "1")("offline import retains SQL storage, KV, alarm identity, D1 and remaps file keys", async () => {
  const options = await fixture();
  options.executable ||= await ensureWorkerdRuntime({ dataRoot: join(import.meta.dir, "../../.artifacts/test-runtimes") });
  const { project, dataDir } = options;
  const old = "e".repeat(64);
  const source = join(project, "source.sqlite"), facet = join(project, "facet.sqlite"), auth = join(project, "auth.sqlite");
  const setup = (path: string, sql: string) => {
    const db = new Database(path, { create: true });
    try { db.exec(sql); } finally { db.close(); }
  };
  setup(source, `
    create table _cf_ALARM(scope text primary key,at_ms integer);
    insert into _cf_ALARM values ('CanvasFiles:${old}', 1);
    create table _cf_KV(scope text, k text, v text, primary key(scope,k));
    insert into _cf_KV values ('CanvasFiles:${old}','a',x'ff0f220872657461696e6564');
    insert into _cf_KV values ('CanvasFiles:${old}','b','{"legacy":true}');
  `);
  setup(facet, `
    create table user_table(id integer primary key autoincrement, payload blob);
    insert into user_table values (9007199254740993, x'0001ff');
  `);
  setup(auth, "create table profiles(id integer primary key); insert into profiles values (42)");
  const before = await readFile(source);
  const counts = await importWorkerdStore({
    ...options, cells: [
      { className: "CanvasFiles", id: old, name: "team", sqlitePath: source, facets: [{ name: "canvas", sqlitePath: facet }] },
      { className: "__D1Database", id: "account-id", name: "accounts", sqlitePath: auth, facets: [] },
    ],
    blobs: () => [{ bucket: "uploads", key: "canvases/" + old + "/doc", uploaded: 1653999999000, body: Buffer.from("data"),
      httpMetadata: { contentType: "text/plain" }, customMetadata: { name: "été.txt" } }],
  });
  expect(counts).toEqual({ cells: 2, facets: 1, blobs: 1, alarms: 1, kv: 2 });
  expect(await readFile(source)).toEqual(before);
  const dir = join(dataDir, "migration-CanvasFiles");
  const scheduler = new Database(join(dir, "metadata.sqlite"), { readwrite: true, create: false });
  const alarm = scheduler.query<{ actor_id: string; actor_name: string; scheduled_time: number }, []>("select * from _cf_ALARM").get()!;
  scheduler.close();
  expect(alarm.actor_id).not.toBe(old);
  expect(alarm).toMatchObject({ actor_name: "team", scheduled_time: 1000000 });
  const parent = new Database(join(dir, alarm.actor_id + ".sqlite"), { readwrite: true, create: false });
  try {
    expect(parent.query("select value from _cf_METADATA where key=1").get()).toEqual({ value: 1000000 });
    expect(parent.query("select key from _cf_KV order by key").values()).toEqual([["a"], ["b"]]);
  } finally { parent.close(); }
  const child = new Database(join(dir, alarm.actor_id + ".1.sqlite"), { readwrite: true, create: false });
  try {
    expect(child.query("select cast(id as text),hex(payload) from user_table").values()).toEqual([["9007199254740993", "0001FF"]]);
  } finally { child.close(); }
  const dbDir = join(dataDir, "d1", "D1Database");
  const d1File = (await readdir(dbDir)).find(f => /^[0-9a-f]{64}\.sqlite$/.test(f))!;
  const db = new Database(join(dbDir, d1File), { readwrite: true, create: false });
  try { expect(db.query("select * from profiles").values()).toEqual([[42]]); }
  finally { db.close(); }
  // Expose only the R2 binding. No runtime may consume the due alarm here.
  const service = await launchMaintenance({ ...options, config: { name: "migration", r2_buckets: options.config.r2_buckets } });
  try {
    const read = (id: string) => service.call("/blob?bucket=uploads&key=canvases/" + id + "/doc");
    expect((await read(old)).status).toBe(404);
    const saved = await read(alarm.actor_id);
    expect(await saved.text()).toBe("data");
    const attrs = JSON.parse(Buffer.from(saved.headers.get("x-metadata")!, "base64").toString());
    expect(attrs.customMetadata).toEqual({ name: "été.txt", "artifacts-uploaded": new Date(1653999999000).toISOString() });
  } finally { await service.stop(); }
}, 30_000);
