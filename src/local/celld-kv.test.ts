import { ensureWorkerdRuntime } from "./workerd-runtime";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CelldCell } from "./celld-reader";
import { celldId } from "./host-state";
import { importHostKv, kvEntries, resolveCelldKv } from "./celld-kv";
import { launchMaintenance } from "./workerd-import";

const id = "gallery.sessions:stable-$1";
const config = { name: "custom-host", kv_namespaces: [{ binding: "SESSIONS", id }] };
const cell = (path: string): CelldCell => ({
  className: "__KvNamespace", id: celldId("cells:v1:kv:__KvNamespace", id + "/0"), sqlitePath: path, facets: [],
});

test("custom KV migration matches the celld namespace ID, rejects conflicts and ignores binding renames", () => {
  const source = cell("unused");
  const renamed = { kv_namespaces: [{ id, binding: "RENAMED" }] };
  expect(resolveCelldKv([source], renamed)).toEqual([{ ...source, name: id + "/0" }]);
  expect(() => resolveCelldKv([source, source], config)).toThrow("duplicate");
  expect(() => resolveCelldKv([{ ...source, name: "other/0" }], config)).toThrow("invalid");
  expect(() => resolveCelldKv([source], { kv_namespaces: [{ id: "other", binding: "SESSIONS" }] })).toThrow("Unmatched");
  expect(() => resolveCelldKv([source], { kv_namespaces: [{ id: "../other" }] })).toThrow("Invalid");
});

async function fixture(project: string) {
  const source = cell(join(project, "kv.sqlite"));
  const db = new Database(source.sqlitePath, { create: true });
  const body = Uint8Array.of(0, 254, 255);
  const digest = createHash("sha256").update(body).digest("hex");
  const expiration = Math.floor(Date.now() / 1000) + 600;
  try {
    db.exec("create table __kv(name text primary key, value blob, blob_id text, size integer, metadata text, expires_at integer)");
    db.query("insert into __kv values(?, null, ?, ?, ?, ?)").run("doc", "v2:e2:" + digest, body.length, JSON.stringify({ title: "été" }), expiration * 1000);
    db.exec("insert into __kv values('old', x'ff', null, 1, null, 0)");
    db.exec("insert into __kv values('inline', x'0001', null, 2, null, null)");
  } finally { db.close(); }
  const expected = "kv/blobs-v2/__KvNamespace:" + source.id + "/e2/" + digest;
  return { source, body, expiration, readKvBlob: (path: string) => path === expected ? body : undefined };
}

test("custom KV migration checks large-value references, expiry, metadata and inline bytes", async () => {
  const project = await mkdtemp(join(tmpdir(), "host-kv-"));
  try {
    const { source, body, expiration, readKvBlob } = await fixture(project);
    const [resolved] = resolveCelldKv([source], config);
    const rows = [...kvEntries(resolved!, readKvBlob)];
    expect(rows.map(row => ({ ...row, body: [...row.body] }))).toEqual([
      { id, key: "doc", body: [...body], metadata: { title: "été" }, expiration },
      { id, key: "inline", body: [0, 1] },
    ]);
    expect(() => [...kvEntries(resolved!, () => Uint8Array.of(1, 2, 3))]).toThrow("corrupt");
  } finally { await rm(project, { recursive: true, force: true }); }
});

test.skipIf(process.env.WORKERD_INTEGRATION !== "1")("custom KV remains readable by its real binding after workerd restarts", async () => {
  const project = await mkdtemp(join(tmpdir(), "host-kv-import-"));
  try {
    const { source, readKvBlob, body, expiration } = await fixture(project);
    const executable = process.env.WORKERD_BIN ?? await ensureWorkerdRuntime({ dataRoot: join(import.meta.dir, "../../.artifacts/test-runtimes") });

    const options = { project, dataDir: join(project, "data"), config, executable };
    expect(await importHostKv({ ...options, cells: [source], readKvBlob })).toBe(2);
    const service = await launchMaintenance({ ...options, workerExtra: `
      async function handleExtra(request, env) {
        const { value, metadata } = await env.SESSIONS.getWithMetadata("doc", "arrayBuffer");
        const { keys } = await env.SESSIONS.list();
        return Response.json({value:[...new Uint8Array(value)],metadata,keys:keys.map(k=>[k.name,k.expiration ?? null])});
      }` });
    try {
      expect(await (await service.call("/verify")).json()).toEqual({
        value: [...body], metadata: { title: "été" }, keys: [["doc", expiration], ["inline", null]],
      });
    } finally { await service.stop(); }
  } finally { await rm(project, { recursive: true, force: true }); }
}, 30000);
