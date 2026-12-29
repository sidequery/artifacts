import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCelldStore } from "./celld-reader";

const roots: string[] = [];
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { force: true, recursive: true }); });

const scope = "CanvasLibrary:" + "a".repeat(64);
function fixture() {
  const stage = mkdtempSync(join(tmpdir(), "celld-reader-"));
  roots.push(stage);
  const source = join(stage, "store with spaces.sqlite3");
  const db = new Database(source, { create: true });
  db.exec("create table objects (key text primary key, body blob, attributes text, modified_ms integer default 1653999999000)");
  const put = (key: string, body: Uint8Array, attrs = "[]") =>
    db.query("insert into objects(key,body,attributes) values (?, ?, ?)").run(key, body, attrs);
  return { stage, source, put, done() { db.close(); } };
}

// Small, independent LTX writer for the sized-block variant. Every page is
// one literal run. The real runtime integration also exercises LZ4 frames.
function frame(name: string | null, txid: number) {
  const db = new Database(":memory:");
  db.exec(`pragma page_size = 512;
    create table _cf_METADATA (scope text, actor_name text);
    create table _cf_FACETS (scope text, path text, image blob);
    create table _cf_ALARM (scope text, at_ms integer);
    insert into _cf_ALARM values ('${scope}', 2000000000000);`);
  if (name) db.query("insert into _cf_METADATA values (?, ?)").run(scope, name);
  const image = db.serialize();
  db.close();
  const header = Buffer.alloc(100);
  header.write("LTX1");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(512, 8);
  header.writeUInt32BE(image.length / 512, 12);
  header.writeBigUInt64BE(BigInt(txid), 16);
  header.writeBigUInt64BE(BigInt(txid), 24);
  const bytes: Uint8Array[] = [header], feed: Uint8Array[] = [header];
  const index: number[] = [];
  function push(n: number) {
    while (n > 127) { index.push((n & 127) | 128); n >>>= 7; }
    index.push(n);
  }
  let pos = header.length;
  for (let i = 0; i < image.length / 512; i++) {
    const block = Buffer.alloc(10);
    block.writeUInt32BE(i + 1);
    block.writeUInt16BE(1, 4);
    block.writeUInt32BE(515, 6);
    const page = image.subarray(i * 512, (i + 1) * 512);
    bytes.push(block, Buffer.from([0xf0, 255, 242]), page);
    feed.push(block, page);
    push(i + 1); push(pos); push(525);
    pos += 525;
  }
  push(0);
  const lengthAndPost = Buffer.alloc(16);
  lengthAndPost.writeBigUInt64BE(BigInt(index.length));
  const tail = Buffer.concat([Buffer.alloc(6), Buffer.from(index), lengthAndPost]);
  // Direct bit-at-a-time CRC-64/GO-ISO, independent of the reader's lookup table.
  let crc = 0xffffffffffffffffn;
  for (const b of Buffer.concat([...feed, tail])) {
    crc ^= BigInt(b);
    for (let bit = 0; bit < 8; bit++) crc = (crc >> 1n) ^ (crc & 1n ? 0xd800000000000000n : 0n);
  }
  const checksum = Buffer.alloc(8);
  checksum.writeBigUInt64BE((~crc & 0xffffffffffffffffn) | (1n << 63n));
  return Buffer.concat([...bytes, tail, checksum]);
}

function key(epoch: number, txid: number) {
  const hex = txid.toString(16).padStart(16, "0");
  return `cells/${scope}/ltx/e${epoch}/0000/${hex}-${hex}.ltx`;
}

function bundle(epoch: number, txid: number, bytes: Buffer) {
  const footer = Buffer.alloc(2 + scope.length + 32 + 8);
  footer.writeUInt16LE(scope.length, 0);
  footer.write(scope, 2);
  footer.writeBigUInt64LE(BigInt(epoch), 2 + scope.length);
  footer.writeBigUInt64LE(BigInt(txid), 10 + scope.length);
  footer.writeBigUInt64LE(BigInt(bytes.length), 26 + scope.length);
  footer.writeUInt32LE(footer.length - 8, footer.length - 8);
  footer.write("CLB1", footer.length - 4);
  return Buffer.concat([bytes, footer]);
}

test("cold restore uses the latest epoch, preserves alarms and decodes R2 metadata without changing the source", async () => {
  const f = fixture();
  f.put(key(1, 1), Buffer.from("retired"));
  f.put(`cells/${scope}/ltx/retired.json`, Buffer.from('{"retired_below":2}'));
  f.put(key(2, 1), frame("old", 1));
  f.put(key(2, 2), frame("fenced", 2));
  f.put(key(3, 2), frame("new", 2));
  f.put("log/node/generation/bundle/e1-00000001.ltxb", bundle(3, 2, frame("new", 2)));
  f.put("r2/upload-folder/a%20b/%/%25", Buffer.from("body"), JSON.stringify([
    { kind: "metadata", name: "celld-r2", value: JSON.stringify({ custom: { Color: "green" }, checksums: { md5: "841a2d689ad86bd1611447453c22c6fc" } }) },
    { kind: "content-type", value: "text/plain" },
  ]));
  f.done();
  const before = readFileSync(f.source);
  const result = await readCelldStore(f);
  try {
    expect(result.cells).toMatchObject([{ name: "new", className: "CanvasLibrary", id: "a".repeat(64), facets: [] }]);
    const db = new Database(result.cells[0].sqlitePath, { readonly: true });
    try {
      expect(db.query("select at_ms from _cf_ALARM").get()).toEqual({ at_ms: 2000000000000 });
    } finally { db.close(); }
    const [blob] = [...result.blobs()];
    expect(blob).toMatchObject({ uploaded: 1653999999000, bucket: "upload-folder", key: "a b//%", customMetadata: { Color: "green" }, httpMetadata: { contentType: "text/plain" } });
    expect(new TextDecoder().decode(blob.body)).toBe("body");
  } finally { result.close(); }
  expect(readFileSync(f.source)).toEqual(before);
  expect(readdirSync(f.stage)).toEqual(["store with spaces.sqlite3"]);
});

test("an unnamed object is returned for explicit mapping, never silently skipped", async () => {
  const f = fixture();
  f.put(key(1, 1), frame(null, 1));
  f.done();
  const result = await readCelldStore(f);
  try {
    expect(result.cells).toHaveLength(1);
    expect(result.cells[0].name).toBeUndefined();
  } finally { result.close(); }
});

test("rejects missing transactions, corrupt LTX, and undrained node tails without leaving extracted databases", async () => {
  for (const problem of ["gap", "corrupt", "bundle"] as const) {
    const f = fixture();
    const first = frame("test", 1);
    if (problem === "corrupt") first[first.length - 1] ^= 1;
    f.put(key(1, 1), first);
    if (problem === "gap") f.put(key(1, 3), frame("lost", 3));
    if (problem === "bundle") f.put("log/node/generation/bundle/e1-00000001.ltxb", bundle(1, 2, frame("tail", 2)));
    f.done();
    await expect(readCelldStore(f)).rejects.toThrow({ gap: "Missing celld LTX transaction", corrupt: "checksum mismatch", bundle: "Undrained celld node bundle" }[problem]);
    expect(readdirSync(f.stage)).toEqual(["store with spaces.sqlite3"]);
  }
});

test("never opens an immutable view over an uncheckpointed source", async () => {
  const f = fixture();
  f.done();
  writeFileSync(f.source + "-wal", "pending");
  await expect(readCelldStore(f)).rejects.toThrow("Uncheckpointed");
});
