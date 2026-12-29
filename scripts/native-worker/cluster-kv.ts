import type { Database } from "bun:sqlite";

// celld's _cf_KV.v is a V8 structured clone, or JSON text on older installations.
// Neither Bun's JSC serializer nor standalone workerd's node:v8 stubs can read
// the former. Decode in a real V8 process and transfer a graph, not a JSON copy
// of the value. The same encoder checks the value read back from workerd.
const encoder = String.raw`
function encodeKVGraph(root) {
  const nodes = [], seen = new Map();
  function encode(value) {
    if (value === undefined) return ["undefined"];
    if (typeof value === "bigint") return ["bigint", String(value)];
    if (typeof value === "number") {
      if (Object.is(value, -0)) return ["number", "-0"];
      return Number.isFinite(value) ? value : ["number", String(value)];
    }
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (seen.has(value)) return ["ref", seen.get(value)];
    const index = nodes.length;
    seen.set(value, index);
    nodes.push(null);
    const fields = () => Object.keys(value).map(key => [key, encode(value[key])]);
    if (Array.isArray(value)) nodes[index] = ["array", value.length, fields()];
    else if (value instanceof Date) nodes[index] = ["date", encode(value.getTime())];
    else if (value instanceof RegExp) nodes[index] = ["regexp", value.source, value.flags];
    else if (value instanceof Map) nodes[index] = ["map", Array.from(value, ([k,v]) => [encode(k), encode(v)])];
    else if (value instanceof Set) nodes[index] = ["set", Array.from(value, encode)];
    else if (value instanceof ArrayBuffer) {
      // A view of a resizable buffer may have a fixed or tracking length.
      // We cannot distinguish the two from its current length.
      if (value.resizable) throw new Error("Resizable buffer");
      const bytes = new Uint8Array(value);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      nodes[index] = ["bytes", btoa(binary)];
    } else if (ArrayBuffer.isView(value)) {
      nodes[index] = ["view", value.constructor.name, encode(value.buffer), value.byteOffset,
        value instanceof DataView ? value.byteLength : value.length];
    } else if (value instanceof Boolean || value instanceof String || value instanceof Number ||
               Object.getPrototypeOf(value) === BigInt.prototype) {
      nodes[index] = ["boxed", encode(value.valueOf())];
    } else if (value instanceof Error) {
      nodes[index] = ["error", value.name, ["message", "stack", "cause"]
        .filter(k => Object.hasOwn(value, k)).map(k => [k, encode(value[k])])];
    } else if (Object.getPrototypeOf(value) === Object.prototype) nodes[index] = ["object", fields()];
    else throw new Error("Unknown structured clone type");
    return ["ref", index];
  }
  return [encode(root), nodes];
}
`;

const decoderProgram = encoder + String.raw`
import { Deserializer } from "node:v8";
import { createInterface } from "node:readline";
if (process.versions.bun) process.exit(1);
for await (const line of createInterface({ input: process.stdin })) {
  try {
    let value;
    if (line[0] === "j") value = JSON.parse(Buffer.from(line.slice(1), "base64").toString("utf8"));
    else {
      const bytes = Buffer.from(line.slice(1), "base64");
      if (bytes[0] !== 255) throw new Error("Unsupported stored stub or format");
      const decoder = new Deserializer(bytes);
      if (!decoder.readHeader()) throw new Error("Invalid V8 header");
      value = decoder.readValue();
      let trailing;
      try { trailing = decoder.readRawBytes(1); } catch {}
      if (trailing) throw new Error("Trailing bytes");
    }
    if (value === undefined) throw new Error("Undefined root cannot be stored");
    process.stdout.write(JSON.stringify(encodeKVGraph(value)) + "\n");
  } catch {
    // Never print the failed value. It might contain app secrets.
    process.stdout.write("null\n");
  }
}
`;

// Included as module source in the private migration Worker, never as app code.
export const kvWorkerSource = encoder + String.raw`
async function transferKV(storage, msg) {
  if (msg.checkEmpty) {
    if ((await storage.list({ limit: 1 })).size) throw new Error("Destination KV is not empty");
    return true;
  }
  const [root, nodes] = msg.graph;
  const refs = new Map();
  function decode(token) {
    if (!Array.isArray(token)) return token;
    const [kind, id] = token;
    if (kind === "undefined") return undefined;
    if (kind === "number") return Number(id);
    if (kind === "bigint") return BigInt(id);
    if (kind !== "ref") throw new Error("Invalid KV value");
    if (refs.has(id)) return refs.get(id);
    const [tag, a, b, offset, length] = nodes[id];
    let value;
    switch (tag) {
      case "array": value = new Array(a); break;
      case "object": value = {}; break;
      case "date": value = new Date(decode(a)); break;
      case "regexp": value = new RegExp(a, b); break;
      case "set": value = new Set(); break;
      case "map": value = new Map(); break;
      case "boxed": value = Object(decode(a)); break;
      case "bytes": value = Uint8Array.from(atob(a), c => c.charCodeAt(0)).buffer; break;
      case "view": {
        const views = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
          Int32Array, Uint32Array, BigInt64Array, BigUint64Array, Float32Array, Float64Array,
          Float16Array: globalThis.Float16Array, DataView };
        if (!Object.hasOwn(views, a) || !views[a]) throw new Error("Unknown KV buffer view");
        value = new views[a](decode(b), offset, length);
        break;
      }
      case "error": {
        const types = { Error, TypeError, RangeError, ReferenceError, SyntaxError, URIError, EvalError };
        if (!Object.hasOwn(types, a)) throw new Error("Unknown KV error type");
        value = new types[a]();
        delete value.stack;
        break;
      }
      default: throw new Error("Unknown KV value");
    }
    refs.set(id, value);
    if (tag === "set") for (const member of a) value.add(decode(member));
    if (tag === "map") for (const [k, v] of a) value.set(decode(k), decode(v));
    if (tag === "object" || tag === "array" || tag === "error") {
      for (const [key, member] of tag === "object" ? a : b) {
        Object.defineProperty(value, key, {
          value: decode(member), enumerable: tag !== "error", configurable: true, writable: true
        });
      }
    }
    return value;
  }
  await storage.put(msg.key, decode(root), { noCache: true });
  const stored = await storage.get(msg.key, { noCache: true });
  if (JSON.stringify(encodeKVGraph(stored)) !== JSON.stringify(msg.graph)) {
    throw new Error("Destination KV readback differs");
  }
  return true;
}
`;

type RequestKV = (message: Record<string, unknown>) => Promise<unknown>;

export async function transferCellKV(db: Database, request: RequestKV): Promise<number> {
  if (await request({ op: "kv", checkEmpty: true }) !== true) throw new Error("Could not verify destination KV");
  if (!db.query("select 1 from sqlite_schema where type='table' and name='_cf_KV'").get()) return 0;
  const scopes = db.query("select distinct scope from _cf_KV limit 2").all();
  if (!scopes.length) return 0;
  if (scopes.length !== 1) throw new Error("Cannot combine multiple celld KV scopes in one object");
  const node = Bun.which("node");
  if (!node) throw new Error("Cluster KV migration requires Node.js with the V8 deserializer on PATH");

  // One process per nonempty cell, one value in flight. Only the trusted
  // decoder is executable. Data travels on stdin, never argv or a temp file.
  const child = Bun.spawn([node, "--input-type=module", "--eval", decoderProgram], {
    env: {}, stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const reader = child.stdout.getReader();
  let count = 0;
  try {
    const rows = db.query<{ k: string; v: Uint8Array | string | null }, []>(
      "select k, case when typeof(v)='blob' then v else cast(v as text) end as v from _cf_KV order by k",
    );
    for (const { k, v } of rows.iterate()) {
      if (typeof k !== "string") throw new Error("Invalid celld KV key");
      const payload = v instanceof Uint8Array ? "v" + Buffer.from(v).toString("base64") : "j" + Buffer.from(v ?? "null").toString("base64");
      child.stdin.write(payload + "\n");
      await child.stdin.flush();
      const decoder = new TextDecoder();
      let line = "";
      while (!line.endsWith("\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Node failed to decode celld KV. Use a current Node.js release");
        line += decoder.decode(chunk.value, { stream: true });
      }
      const graph: unknown = JSON.parse(line);
      if (!graph) throw new Error(`Unsupported or corrupt celld KV value at row ${count + 1}`);
      if (await request({ op: "kv", key: k, graph }) !== true) throw new Error("Could not verify destination KV value");
      count++;
    }
    await child.stdin.end();
    if (await child.exited !== 0) throw new Error("Node KV decoder exited unexpectedly");
    return count;
  } finally {
    reader.releaseLock();
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}
