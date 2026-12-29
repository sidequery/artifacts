// Read the committed object-store history, never the warm runtime's disposable
// db.sqlite. See denoland/celld v0.6.1 crates/ltx/{reference/ltx-format.md,
// src/client/epochs.rs,src/replica.rs}. All bytes below refer to LTX v3.
import { closeSync, ftruncateSync, openSync, writeSync } from "node:fs";

type Frame = { key: string; epoch: bigint; level: number; first: bigint; last: bigint };
const checksumFlag = 1n << 63n;
const fail = (reason: string): never => { throw new Error(`Invalid celld LTX: ${reason}`); };

export function parseFrame(key: string): Frame {
  const match = /\/ltx\/e([0-9]+)\/000([0-9])\/([0-9a-f]{16})-([0-9a-f]{16})\.ltx$/.exec(key);
  if (!match) throw new Error(`Unsupported celld LTX path: ${key}`);
  const [, epoch, level, first, last] = match;
  return { key, epoch: BigInt(epoch), level: Number(level), first: BigInt("0x" + first), last: BigInt("0x" + last) };
}

// A reactivation can continue a prior epoch. A late, superseded writer's
// objects are deliberately excluded unless they end exactly at the cut.
function restorePlan(frames: Frame[]): Frame[] {
  const epochs = new Map<bigint, Frame[]>();
  for (const frame of frames) {
    if (frame.first < 1n || frame.first > frame.last) fail("invalid transaction range");
    if (!epochs.has(frame.epoch)) epochs.set(frame.epoch, []);
    epochs.get(frame.epoch)!.push(frame);
  }
  let cut: bigint | undefined;
  const eligible: Frame[] = [];
  for (const epoch of [...epochs.keys()].sort((a, b) => a > b ? -1 : 1)) {
    const group = epochs.get(epoch)!.filter(frame => cut === undefined || frame.last < cut);
    if (cut !== undefined && !group.some(frame => frame.last === cut! - 1n)) continue;
    for (const frame of group) {
      eligible.push(frame);
      if (cut === undefined || frame.first < cut) cut = frame.first;
    }
    if (cut === 1n) break;
  }
  if (cut !== 1n) fail("missing snapshot or predecessor epoch");
  eligible.sort((a, b) => a.first === b.first ? b.level - a.level : a.first < b.first ? -1 : 1);
  const output: Frame[] = [];
  let end = 0n, cursor = 0;
  while (cursor < eligible.length) {
    let best: Frame | undefined;
    while (cursor < eligible.length && eligible[cursor].first <= end + 1n) {
      const next = eligible[cursor++];
      if (!best || next.last > best.last || (next.last === best.last && next.level > best.level)) best = next;
    }
    if (!best) throw new Error(`Missing celld LTX transaction after ${end}`);
    if (best.last > end) {
      output.push(best);
      end = best.last;
    }
  }
  return output;
}

// CRC-64/GO-ISO. The reflected polynomial is 0xd800000000000000.
// Its one-byte lookup table has zeroes in the low 32 bits.
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let crc = BigInt(i);
  for (let j = 0; j < 8; j++) crc = (crc >> 1n) ^ (crc & 1n ? 0xd800000000000000n : 0n);
  return Number(crc >> 32n);
});
class Crc64 {
  private lo = -1;
  private hi = -1;
  add(bytes: Uint8Array) {
    let { lo, hi } = this;
    for (let i = 0; i < bytes.length; i++) {
      const index = (lo ^ bytes[i]) & 255;
      lo = (lo >>> 8) | (hi << 24);
      hi = (hi >>> 8) ^ crcTable[index];
    }
    this.lo = lo;
    this.hi = hi;
  }
  sum() { return checksumFlag | (BigInt(~this.hi >>> 0) << 32n) | BigInt(~this.lo >>> 0); }
}

function inflate(block: Uint8Array, page: Uint8Array) {
  let i = 0, j = 0;
  const length = (n: number) => {
    if (n === 15) {
      let b: number;
      do {
        if (i >= block.length) fail("truncated LZ4 length");
        b = block[i++];
        n += b;
      } while (b === 255);
    }
    return n;
  };
  while (i < block.length) {
    const token = block[i++];
    const literals = length(token >> 4);
    if (i + literals > block.length || j + literals > page.length) fail("invalid LZ4 literal");
    page.set(block.subarray(i, i + literals), j);
    i += literals;
    j += literals;
    if (i === block.length) break;
    if (i + 2 > block.length) fail("truncated LZ4 match");
    const offset = block[i++] | (block[i++] << 8);
    const count = 4 + length(token & 15);
    if (!offset || offset > j || j + count > page.length) fail("invalid LZ4 match");
    // Matches can overlap their source, including one-byte runs.
    for (let k = 0; k < count; k++, j++) page[j] = page[j - offset];
  }
  if (j !== page.length) fail("short page");
}

// celld ships both independent LZ4 frames with a content checksum and
// size-prefixed raw blocks. A page fits in one 64 KiB block.
function decodePage(view: DataView, bytes: Uint8Array, start: number, flags: number, page: Uint8Array) {
  if (flags === 1) {
    const n = view.getUint32(start);
    const end = start + 4 + n;
    if (!n || end > bytes.length || n > page.length + Math.floor(page.length / 255) + 16) fail("invalid block size");
    inflate(bytes.subarray(start + 4, end), page);
    return end;
  }
  if (flags || view.getUint32(start, true) !== 0x184d2204 || bytes[start + 4] !== 0x64 ||
      (Bun.hash.xxHash32(bytes.subarray(start + 4, start + 6), 0) >>> 8 & 255) !== bytes[start + 6]) {
    fail("invalid or unsupported page frame");
  }
  const length = view.getUint32(start + 7, true);
  const block = bytes.subarray(start + 11, start + 11 + (length & 0x7fffffff));
  const end = start + 11 + block.length;
  if (length >>> 31) {
    if (block.length !== page.length) fail("invalid uncompressed page");
    page.set(block);
  } else {
    inflate(block, page);
  }
  if (view.getUint32(end, true) !== 0 || view.getUint32(end + 4, true) !== (Bun.hash.xxHash32(page, 0) >>> 0)) {
    fail("LZ4 frame checksum mismatch");
  }
  return end + 8;
}

function applyFrame(fd: number, frame: Frame, bytes: Uint8Array, previous: { pageSize: number; commit: number }) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pageSize = view.getUint32(8), commit = view.getUint32(12);
  const flags = view.getUint32(4);
  if (bytes.length < 131 || view.getUint32(0) !== 0x4c545831 /* LTX1 */ || (flags & ~2) ||
      pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) ||
      (previous.pageSize && previous.pageSize !== pageSize) ||
      view.getBigUint64(16) !== frame.first || view.getBigUint64(24) !== frame.last) fail("invalid header");
  const post = view.getBigUint64(bytes.length - 16);
  const pre = view.getBigUint64(40);
  const noChecksum = flags === 2;
  if ((noChecksum ? post !== 0n : !(post & checksumFlag)) ||
      (noChecksum || frame.first === 1n ? pre !== 0n : !(pre & checksumFlag))) fail("invalid checksum fields");
  const indexStart = bytes.length - 24 - Number(view.getBigUint64(bytes.length - 24));
  if (indexStart < 106) fail("invalid index size");
  let index = indexStart;
  const varint = () => {
    let value = 0;
    for (let factor = 1; factor <= Number.MAX_SAFE_INTEGER; factor *= 128) {
      if (index >= bytes.length - 24) fail("truncated page index");
      const b = bytes[index++];
      value += (b & 127) * factor;
      if (b < 128) return value;
    }
    return fail("invalid page index");
  };
  const lockPage = 0x40000000 / pageSize + 1;
  const page = new Uint8Array(pageSize);
  const crc = new Crc64();
  crc.add(bytes.subarray(0, 100));
  let offset = 100, lastPage = 0, covered = previous.commit;
  let rolling = checksumFlag;
  while (offset + 6 <= indexStart) {
    const pageNo = view.getUint32(offset);
    const pageFlags = view.getUint16(offset + 4);
    if (pageNo === 0 && pageFlags === 0) break;
    if (pageNo <= lastPage || pageNo > commit || pageNo === lockPage) fail("invalid page order");
    const end = decodePage(view, bytes, offset + 6, pageFlags, page);
    if (end > indexStart || varint() !== pageNo || varint() !== offset || varint() !== end - offset) fail("bad page index");
    crc.add(bytes.subarray(offset, offset + (pageFlags ? 10 : 6)));
    crc.add(page);
    if (!noChecksum && frame.first === 1n) {
      const pageCRC = new Crc64();
      pageCRC.add(bytes.subarray(offset, offset + 4));
      pageCRC.add(page);
      rolling = checksumFlag | (rolling ^ pageCRC.sum());
    }
    if (pageNo > covered) {
      if (covered + 1 === lockPage) covered++;
      if (pageNo !== covered + 1) fail("missing newly committed page");
      covered = pageNo;
    }
    if (writeSync(fd, page, 0, pageSize, (pageNo - 1) * pageSize) !== pageSize) throw new Error("Short database write");
    lastPage = pageNo;
    offset = end;
  }
  if (offset + 6 !== indexStart || varint() !== 0 || index !== bytes.length - 24) fail("invalid page terminator");
  if (covered < commit && !(covered + 1 === lockPage && commit === lockPage)) fail("missing database tail");
  crc.add(bytes.subarray(offset, bytes.length - 8));
  if (crc.sum() !== view.getBigUint64(bytes.length - 8) ||
      (!noChecksum && frame.first === 1n && rolling !== post)) fail("checksum mismatch");
  ftruncateSync(fd, pageSize * commit);
  return { pageSize, commit };
}

export function restoreCelldStream(path: string, frames: Frame[], load: (key: string) => Uint8Array) {
  const fd = openSync(path, "wx", 0o600);
  try {
    let previous = { pageSize: 0, commit: 0 };
    for (const frame of restorePlan(frames)) {
      const body = load(frame.key);
      previous = applyFrame(fd, frame, body, previous);
    }
    if (!previous.commit) fail("empty database");
  } finally { closeSync(fd); }
}
