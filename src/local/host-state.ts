import { Database } from "bun:sqlite";
import { createHash, createHmac } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { PLUGIN_ROOT } from "../paths";
import { artifactDataRoot } from "./data-root";
import type { CelldCell } from "./celld-reader";
import { workerdNamespaces } from "./workerd-config";

export type HostSettings = { stateDir?: string; config?: string; clusterAddr?: string };
export function hostPaths(stateDir?: string, container = process.env.ARTIFACTS_CONTAINER === "1") {
  const project = resolve(stateDir ?? (container ? "/app/.celld" : join(artifactDataRoot(), "server")));
  if (container && project !== "/app/.celld") throw new Error("The container stores state at /app/.celld");
  const legacy = container ? project : join(project, ".celld");
  const store = join(legacy, "dev", "objects.sqlite3");
  const data = join(project, container ? "workerd" : ".workerd");
  return { project, container, legacy, store, data, selected: join(project, "artifacts-selected.json"), receipt: join(data, "artifacts-migration.json") };
}
export type HostPaths = ReturnType<typeof hostPaths>;

// The second lock belongs to the earlier private Canvas launcher. Both must
// remain exclusive from source inspection through atomic publication.
export function lockHost(project: string) {
  const locks: Database[] = [];
  const release = () => { for (const db of locks.reverse()) db.close(); };
  try {
    for (const name of ["server-lock.sqlite", "host-lock.sqlite"]) {
      const path = join(project, name);
      if (name === "host-lock.sqlite" && !existsSync(path)) continue;
      const lock = new Database(path, { create: true });
      locks.push(lock);
      lock.exec("begin exclusive");
    }
    return release;
  } catch (cause) {
    release();
    throw new Error(`Cannot lock ${project}. Stop any running Artifacts or Canvas host first.`, { cause });
  }
}

export async function hostConfig(paths: HostPaths, custom?: string, source = false) {
  const file = resolve(custom ?? (paths.container ? "/app/wrangler.jsonc" : join(PLUGIN_ROOT, "dist/host/wrangler.jsonc")));
  let raw: string;
  try { raw = await readFile(file, "utf8"); }
  catch (cause) {
    if (custom || paths.container) throw new Error(`Cannot read host configuration at ${file}`, { cause });
    throw new Error("Packaged Artifact server assets are missing. From a source checkout, run bun run build:package first.", { cause });
  }
  const config = Bun.JSONC.parse(raw) as Record<string, any>;
  if (typeof config.main !== "string") throw new Error("Host configuration requires a prebuilt main module");
  // Match celld dev's adjacent .dev.vars overrides for legacy deployments.
  // Do not pick up a checkout's private variables for a packaged default host.
  const varsFile = join(dirname(file), ".dev.vars");
  if ((custom || paths.container) && existsSync(varsFile)) {
    const vars = new Map(Object.entries(config.vars ?? {}));
    for (const line of (await readFile(varsFile, "utf8")).split(/\r?\n/)) {
      const at = line.indexOf("=");
      const key = line.slice(0, at).trim();
      if (at < 0 || !key || key.startsWith("#")) continue;
      const value = line.slice(at + 1).trim();
      vars.set(key, value.replace(/^(["'])(.*)\1$/, "$2"));
    }
    config.vars = Object.fromEntries(vars);
  }
  if (!source) for (const key of config.secrets?.required ?? []) {
    if (!process.env[key]) throw new Error("Missing required host binding: " + key);
  }
  config.main = resolve(dirname(file), config.main);
  if (config.assets) config.assets.directory = resolve(dirname(file), config.assets.directory);
  return { config, file };
}

export function storageIdentity(config: Record<string, any>) {
  const namespaces = workerdNamespaces(config);
  const resources: string[] = [
    ...[...namespaces.values()].map(n => "do:" + n.uniqueKey),
    ...(config.durable_objects?.bindings ?? []).map((x: any) => "do:" + x.name + ":" + namespaces.get(x.class_name)?.uniqueKey),
    ...(config.kv_namespaces ?? []).map((x: any) => "kv:" + x.binding + ":" + (x.id ?? x.binding)),
    ...(config.r2_buckets ?? []).map((x: any) => "r2:" + x.binding + ":" + (x.bucket_name ?? x.binding)),
    ...(config.d1_databases ?? []).map((x: any) => "d1:" + x.binding + ":" + (x.preview_database_id ?? x.database_id ?? x.binding)),
  ];
  const vars = config.vars ?? {};
  const scope = createHash("sha256").update(JSON.stringify([
    vars.ENVIRONMENT ?? "production", vars.AUTH_MODE ?? "access", vars.ACCESS_TEAM_DOMAIN ?? "local",
    vars.DEFAULT_WORKSPACE ?? "default",
  ])).digest("hex");
  return { worker: config.name ?? "canvas", resources: resources.sort(), scope };
}

type Identity = ReturnType<typeof storageIdentity>;
export function assertCompatibleStorage(previous: Identity, next: Identity) {
  if (previous.worker !== next.worker || previous.scope !== next.scope || previous.resources.some(name => !next.resources.includes(name))) {
    throw new Error("Host configuration changes a storage binding or library identity. Supply the original --config.");
  }
}

export async function storeHash(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function checkSidecars(store: string) {
  for (const suffix of ["-wal", "-journal"]) {
    if (existsSync(store + suffix) && (await lstat(store + suffix)).size) {
      throw new Error("Uncheckpointed celld store. Stop the original server cleanly first.");
    }
  }
}

export async function storeStamp(path: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || !info.size) throw new Error("Expected an existing, non-empty celld object store");
  return `${info.size}:${info.mtimeNs}`;
}

export async function readReceipt(paths: HostPaths) {
  const item = JSON.parse(await readFile(paths.receipt, "utf8"));
  if (item.version !== 1 || !item.source || !/^[a-f0-9]{64}$/.test(item.digest) || !item.identity?.worker ||
      !Array.isArray(item.identity.resources) || !Array.isArray(item.databases) || !item.id) {
    throw new Error("Invalid workerd migration receipt. Restore the verified state before starting.");
  }
  return item as { version: 1; source: string; digest: string; id: string; identity: Identity; custom: boolean; databases: string[] };
}

export async function requireWorkerdState(paths: HostPaths) {
  const legacy = existsSync(paths.store);
  if (existsSync(paths.selected)) {
    const selected = JSON.parse(await readFile(paths.selected, "utf8"));
    if (selected.version !== 1 || !selected.id || !existsSync(paths.receipt) || (await readReceipt(paths)).id !== selected.id) {
      throw new Error("The selected workerd installation is missing or was partially restored. Restore the complete state directory.");
    }
  }
  if (existsSync(paths.receipt)) {
    await readReceipt(paths);
    return;
  }
  if (existsSync(join(paths.legacy, "dev")) && !legacy) {
    throw new Error("Incomplete celld data directory. Restore the original store before starting.");
  }
  if (legacy) {
    if (existsSync(paths.data)) throw new Error("Both storage formats exist without a verified migration. Refusing to choose between them.");
    await storeStamp(paths.store);
    throw new Error("Existing celld storage requires offline migration. Stop the previous release, back up the project and run artifacts host migrate with the same state directory.");
  }
}

export async function checkClusterPrefix(bucket: string, identity: ReturnType<typeof storageIdentity>) {
  const { S3Client } = await import("@aws-sdk/client-s3");
  const { FleetStore } = await import("../../scripts/native-worker/fleet-store");
  const endpoint = process.env.AWS_ENDPOINT_URL_S3 ?? process.env.AWS_ENDPOINT_URL;
  const client = new S3Client({
    endpoint, region: process.env.AWS_REGION ?? "us-east-1",
    forcePathStyle: process.env.AWS_VIRTUAL_HOSTED_STYLE_REQUEST === "false" || (!!endpoint && process.env.AWS_VIRTUAL_HOSTED_STYLE_REQUEST !== "true"),
  });
  try {
    const store = new FleetStore(client, bucket);
    await validateClusterSource(store, identity);
  } finally { client.destroy(); }
}

export async function validateClusterSource(
  store: Pick<import("../../scripts/native-worker/fleet-store").FleetStore, "json" | "hasPrefix">,
  identity: ReturnType<typeof storageIdentity>,
) {
  const receipt = await store.json<Record<string, any>>("artifacts-migration.json");
  if (receipt) {
    const r = receipt.value;
    if (r?.version !== 1 || r.state !== "verified" || r.fleet !== false || r.worker !== identity.worker ||
        r.apps !== 0 || !/^[a-f0-9]{64}$/.test(r.source) || r.results?.length !== 1 || !r.identity) {
      throw new Error("Incomplete migration or incompatible workerd cluster. Check the destination and its migration receipt.");
    }
    assertCompatibleStorage(r.identity, identity);
  }
  for (const prefix of ["artifacts-workerd/", "cells/", "deploy/"]) {
    if (await store.hasPrefix(prefix)) throw new Error("Existing native fleet or celld store. Use a separate managed workerd cluster prefix.");
  }
}

export async function checkWorkerdState(paths: HostPaths, config: Record<string, any>, settings: HostSettings) {
  const identity = storageIdentity(config);
  if (existsSync(paths.receipt)) {
    const receipt = await readReceipt(paths);
    if (receipt.custom && !settings.config) throw new Error("The imported installation requires its original --config FILE");
    assertCompatibleStorage(receipt.identity, identity);
    for (const name of receipt.databases) {
      if (name.split("/").some(part => !part || part === "." || part === "..") || !existsSync(join(paths.data, name))) {
        throw new Error("Incomplete workerd restore. An imported database is missing.");
      }
    }
    if (existsSync(paths.store)) {
      await checkSidecars(paths.store);
      if (receipt.source !== await storeStamp(paths.store) && receipt.digest !== await storeHash(paths.store)) {
        throw new Error("The celld source changed after migration. Reconcile the two histories before restarting.");
      }
    }
  }
  const cluster = settings.clusterAddr;
  const bucket = process.env.WORKERD_CLUSTER_BUCKET;
  if (cluster && (!settings.config || !bucket || !(process.env.WORKERD_CLUSTER_KEY || process.env.WORKERD_CLUSTER_KEY_FILE))) {
    throw new Error("--cluster-addr requires --config, WORKERD_CLUSTER_BUCKET and WORKERD_CLUSTER_KEY or WORKERD_CLUSTER_KEY_FILE");
  }
  if (cluster && bucket?.startsWith("s3://")) await checkClusterPrefix(bucket, identity);
  const path = join(paths.data, "artifacts-state.json");
  const mode = cluster ? createHash("sha256").update(bucket!).digest("hex") : "standalone";
  if (existsSync(path)) {
    const saved = JSON.parse(await readFile(path, "utf8"));
    if (saved.version !== 1 || saved.mode !== mode || saved.worker !== identity.worker || saved.custom !== !!settings.config) {
      throw new Error("Cannot change the storage mode, cluster bucket or Worker name in this state directory");
    }
    assertCompatibleStorage(saved.identity, identity);
  } else {
    if (cluster && existsSync(paths.data) && (await readdir(paths.data)).length) {
      throw new Error("A workerd cluster requires a separate state directory. Migrate the fleet before starting.");
    }
    if (existsSync(paths.data) && !(await stat(paths.data)).isDirectory()) throw new Error("Invalid workerd data directory");
    return async () => writeFile(path, JSON.stringify({ version: 1, mode, identity, worker: identity.worker, custom: !!settings.config }) + "\n", { flag: "wx", mode: 0o600 });
  }
}

// Match celld 0.6.1 engine_api.rs. Only accept an explicitly supplied actor
// name if it maps to that exact source object under the configured namespace.
export function celldId(namespace: string, name: string) {
  const key = createHash("sha256").update(namespace).digest();
  const sign = (input: string | Buffer) => createHmac("sha256", key).update(input).digest().subarray(0, 16);
  const prefix = sign(name);
  return Buffer.concat([prefix, sign(prefix)]).toString("hex");
}

export function resolveCelldNames(cells: CelldCell[], config: Record<string, any>, names: Record<string, string> = {}) {
  const worker = config.name ?? "canvas";
  const unused = new Set(Object.keys(names));
  const namespaces = workerdNamespaces(config);
  for (const cell of cells) {
    const id = cell.className + ":" + cell.id;
    if (cell.className === "__D1Database") {
      // celld falls back to database_name. The workerd binding falls back to
      // its binding name, so preserve the data even when they differ.
      const db = (config.d1_databases ?? []).find((d: any) => {
        const source = d.database_id ?? d.database_name;
        return source && celldId("cells:v1:d1:__D1Database", source) === cell.id;
      });
      if (!db || (cell.name !== undefined && cell.name !== (db.database_id ?? db.database_name))) {
        throw new Error("No matching source D1 identity for " + id);
      }
      cell.name = db.preview_database_id ?? db.database_id ?? db.binding;
      continue;
    }
    if (!namespaces.has(cell.className)) throw new Error("Missing deployment binding for " + id + ". Supply the original --config.");
    const key = `cells:v1:${Buffer.byteLength(worker)}:${worker}:${cell.className}`;
    if (unused.delete(id)) {
      if (typeof names[id] !== "string" || cell.name !== undefined && cell.name !== names[id]) throw new Error("Conflicting mapping for " + id);
      cell.name = names[id];
    }
    if (cell.name === undefined) {
      cell.name = ["deployment", "team", "runner-pool", JSON.stringify(["private", config.vars?.ACCESS_TEAM_DOMAIN ?? "local", "local"])]
        .find(name => celldId(key, name) === cell.id);
    }
    if (cell.name === undefined) throw new Error("Missing logical name for " + id + ". Supply it with --names FILE.");
    if (celldId(key, cell.name) !== cell.id) throw new Error("Source Worker or actor name does not match " + id);
  }
  if (unused.size) throw new Error("Name mapping includes unknown source objects");
}
