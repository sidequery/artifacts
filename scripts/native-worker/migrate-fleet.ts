import { constants, Database } from "bun:sqlite";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { GetObjectCommand, ListObjectsV2Command, S3Client, type GetObjectCommandOutput } from "@aws-sdk/client-s3";
import {
  FLEET_REGISTRY_VAR,
  readFleetRegistry,
  type FleetPointer,
} from "../../cloudflare/native-worker/fleet-contract";
import { classAlias, type NativeDeployment } from "../../cloudflare/native-worker/types";
import { readCelldStore, type CelldCell } from "../../src/local/celld-reader";
import { kvMaintenanceBindings, resolveCelldKv } from "../../src/local/celld-kv";
import { resolveCelldNames, storageIdentity } from "../../src/local/host-state";
import { ensureWorkerdRuntime } from "../../src/local/workerd-runtime";
import { validateWorkerdHostConfig, workerdNamespaces } from "../../src/local/workerd-config";
import { checkClusterSource, transferCluster } from "./cluster-transfer";
import { FleetStore } from "./fleet-store";
import {
  currentPublication,
  loadDeployment,
  validateFleetReceipt,
  WorkerdFleetPublisher,
  workerdBucket,
  type HostConfig,
} from "./fleet-workerd";
import { validateDeployment } from "./operator";
import { nativeCellIds, nativeImportConfig, splitNativeCells } from "./operator-migration";

type OldStore = Awaited<ReturnType<typeof readCelldStore>>;
type Entry = { key: string; etag: string; size: number; modified: number };
type Inventory = { fingerprint: string; count: number; bytes: number };
type SourceOptions = {
  config: string;
  source: string;
  destination: string;
  scratch: string;
  apply: boolean;
  names?: string;
  facets?: string;
  fleet: boolean;
};

export function migrationStores(client: S3Client, source: string, destination: string) {
  // Avoid URL normalization changing a namespace, especially between the SDK
  // and workerd. Never allow a second cluster inside the old fleet's prefix.
  for (const uri of [source, destination]) {
    if (!/^s3:\/\/[a-z0-9][a-z0-9.-]*(?:\/[\w.~+-]+)*\/?$/.test(uri) || /\/(?:\.|\.\.)(?:\/|$)/.test(uri)) {
      throw new Error("Use a canonical s3://bucket/prefix without escapes, query strings or traversal");
    }
  }
  const from = new FleetStore(client, source),
    to = new FleetStore(client, destination);
  if (from.bucket === to.bucket && (from.key("").startsWith(to.key("")) || to.key("").startsWith(from.key("")))) {
    throw new Error("The celld source and workerd destination must be disjoint");
  }
  return { from, to };
}

export function storageAttributes(result: GetObjectCommandOutput) {
  const entries: { kind: string; name?: string; value: string }[] = [];
  for (const [name, value] of Object.entries(result.Metadata ?? {})) entries.push({ kind: "metadata", name, value });
  for (const [kind, value] of Object.entries({
    "content-type": result.ContentType,
    "content-encoding": result.ContentEncoding,
    "content-language": result.ContentLanguage,
    "content-disposition": result.ContentDisposition,
    "cache-control": result.CacheControl,
  }))
    if (value !== undefined) entries.push({ kind, value });
  return JSON.stringify(entries);
}

async function readObject(store: FleetStore, e: Entry) {
  const result = await store.client.send(
    new GetObjectCommand({ Bucket: store.bucket, Key: store.key(e.key), IfMatch: e.etag }),
  );
  if (!result.Body) throw new Error("Missing celld snapshot object");
  const body = await result.Body.transformToByteArray();
  if (result.ETag !== e.etag || body.length !== e.size) throw new Error("celld object changed during snapshot");
  return { body, attributes: storageAttributes(result) };
}

export async function inventory(store: FleetStore, save?: (entry: Entry) => Promise<void>): Promise<Inventory> {
  const hash = createHash("sha256"),
    prefix = store.key("");
  let continuation: string | undefined,
    count = 0,
    bytes = 0;
  do {
    const result = await store.client.send(
      new ListObjectsV2Command({
        Bucket: store.bucket,
        Prefix: prefix,
        ContinuationToken: continuation,
      }),
    );
    for (const object of result.Contents ?? []) {
      if (!object.Key?.startsWith(prefix) || !object.ETag || !object.LastModified || object.Size === undefined) {
        throw new Error("Incomplete source object listing");
      }
      const e = {
        key: object.Key.slice(prefix.length),
        etag: object.ETag,
        size: object.Size,
        modified: object.LastModified.getTime(),
      };
      // Hash the entire deployment, including leases, manifests and wake state.
      // Download only the logical store and the recovery records.
      hash.update(JSON.stringify(e) + "\n");
      if (/^nodes\/[^/]+\.json$/.test(e.key)) {
        const lease = JSON.parse(new TextDecoder().decode((await readObject(store, e)).body));
        if (!Number.isSafeInteger(lease.expires_ms) || lease.expires_ms + 5000 > Date.now()) {
          throw new Error("celld still has a live or invalid lease. Stop all writers and let node leases expire.");
        }
      }
      if (/^(?:cells|kv|r2)\//.test(e.key) || /^log\/[^/]+\/bundle\/.+\.ltxb$/.test(e.key)) {
        count++;
        bytes += e.size;
        await save?.(e);
      }
    }
    const next = result.IsTruncated ? result.NextContinuationToken : undefined;
    if (result.IsTruncated && (!next || next === continuation)) throw new Error("Incomplete celld bucket pagination");
    continuation = next;
  } while (continuation);
  return { fingerprint: hash.digest("hex"), count, bytes };
}

// The temporary SQLite file uses the same data interface as celld dev. Each
// GET is conditional, and a final re-list also detects additions and deletions.
export async function snapshot(store: FleetStore, path: string) {
  const db = new Database(path, { create: true });
  try {
    db.exec(
      "pragma journal_mode=off; pragma synchronous=off; pragma temp_store=memory; create table objects(key text primary key,body blob not null,attributes text not null,modified_ms integer not null);",
    );
    const insert = db.query("insert into objects values(?,?,?,?)");
    db.exec("begin");
    const result = await inventory(store, async (entry) => {
      const { body, attributes } = await readObject(store, entry);
      insert.run(entry.key, body, attributes, entry.modified);
    });
    db.exec("commit");
    if (!result.count) throw new Error("No celld data found at the source prefix");
    return result;
  } finally {
    db.close();
  }
}

type Manifest = { script_name: string; version: string; raw_metadata: { bindings: { name: string; text?: string }[] } };
async function registry(source: FleetStore, config: HostConfig) {
  const pointer = (await source.json<FleetPointer>("deploy/current.json"))?.value;
  if (
    !pointer ||
    pointer.script_name !== config.name ||
    !/^[a-f0-9]{16,64}$/.test(pointer.version) ||
    pointer.prefix !== `deploy/${config.name}/${pointer.version}`
  )
    throw new Error("Incorrect celld deployment or Worker name");
  const m = (await source.json<Manifest>(pointer.prefix + "/manifest.json"))?.value;
  if (
    !m ||
    m.script_name !== config.name ||
    m.version !== pointer.version ||
    !Array.isArray(m.raw_metadata?.bindings)
  ) {
    throw new Error("Missing or inconsistent celld deployment manifest");
  }
  return readFleetRegistry(m.raw_metadata.bindings.find((b) => b.name === FLEET_REGISTRY_VAR)?.text);
}

type AppRow = {
  id: string;
  status: string;
  active: string | null;
  desired: string | null;
  resources: string;
  secrets: string;
  provider_state: string;
  snapshot: string | null;
};
function deployments(cells: CelldCell[], config: HostConfig) {
  const apps: NativeDeployment[] = [];
  for (const cell of cells.filter((c) => c.className === "NativeApps")) {
    const db = new Database(
      pathToFileURL(cell.sqlitePath).href + "?mode=ro&immutable=1",
      constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_READONLY,
    );
    try {
      db.exec("pragma trusted_schema=off");
      if (!db.query("select 1 from sqlite_schema where type='table' and name='native_apps'").get()) continue;
      const rows = db
        .query<AppRow, []>(
          `select a.id,a.status,a.active,a.desired,a.resources,a.secrets,a.provider_state,r.snapshot
        from native_apps a left join native_revisions r on a.id=r.app and a.active=r.id
        where a.provider='celld-fleet' order by a.id`,
        )
        .all();
      for (const row of rows) {
        const endpoint = config.vars?.NATIVE_WORKERD_FLEET_OPERATOR_URL;
        if (
          !endpoint ||
          config.vars?.NATIVE_WORKERD_TRUSTED_APPS !== "true" ||
          new URL(endpoint).href !== JSON.parse(row.provider_state).operatorOrigin
        ) {
          throw new Error("Preserve the native fleet operator URL and trusted-app setting");
        }
        if (row.status === "draft" && !row.desired && !row.active) continue;
        if (!row.snapshot || row.status !== "active" || row.active !== row.desired) {
          throw new Error("Reconcile pending native app deployments in celld before migration");
        }
        const revision = JSON.parse(row.snapshot),
          stored = JSON.parse(row.secrets);
        const secrets = Object.fromEntries(revision.manifest.secrets.map((k: string) => [k, stored[k]]));
        const app = validateDeployment({ app: row.id, revision, resources: JSON.parse(row.resources), secrets });
        if (app.revision.id !== row.active) throw new Error("Inconsistent native app revision");
        apps.push(app);
      }
    } finally {
      db.close();
    }
  }
  return apps;
}

export function splitFleet(source: OldStore, host: HostConfig, names: Record<string, string> = {}) {
  const apps = deployments(source.cells, host),
    owners = new Map<string, string>();
  const hostKV = kvMaintenanceBindings(host);
  const kvIds = new Set(hostKV.map(k => k.id));
  const databases = new Set(((host.d1_databases ?? []) as any[]).map(d => d.database_id ?? d.database_name));
  const groups = apps.map((app) => {
    for (const {type, id} of Object.values(app.resources)) {
      if (type === "kv" && kvIds.has(id) || type === "d1" && databases.has(id)) throw new Error("Host and native app share a storage identity");
    }
    const ids = nativeCellIds(app.resources);
    const classes = new Set(
      Object.values(app.resources)
        .filter((r) => r.type === "durable-object")
        .map((r) => classAlias(r.id)),
    );
    const appCells = source.cells.filter(
      (cell) => classes.has(cell.className) || ids.has(cell.className + ":" + cell.id),
    );
    for (const cell of appCells) {
      const key = cell.className + ":" + cell.id;
      if (owners.has(key)) throw new Error("Native apps share a resource");
      owners.set(key, app.app);
    }
    const config = nativeImportConfig(app);
    const mapping = Object.fromEntries(Object.entries(names).filter(([key]) => owners.get(key) === app.app));
    resolveCelldNames(
      appCells.filter((c) => classes.has(c.className)),
      config,
      mapping,
    );
    return { app, config, ...splitNativeCells(appCells, app.resources) };
  });
  const remaining = source.cells.filter((cell) => !owners.has(cell.className + ":" + cell.id));
  const cells = remaining.filter(c => c.className !== "__KvNamespace");
  const kv = resolveCelldKv(remaining.filter(c => c.className === "__KvNamespace"), host);
  resolveCelldNames(cells, host, Object.fromEntries(Object.entries(names).filter(([key]) => !owners.has(key))));
  const resources = [{ app: undefined, config: {...host, kv_namespaces: hostKV}, cells, kv }, ...groups];
  const buckets = new Set<string>();
  const split = resources.map((group) => {
    const ids = new Set<string>((group.config.r2_buckets ?? []).map((b: any) => b.bucket_name ?? b.binding));
    for (const id of ids) {
      if (buckets.has(id)) throw new Error("Multiple apps use the same R2 bucket");
      buckets.add(id);
    }
    return {
      ...group,
      blobs: function* () {
        if (!ids.size) return;
        yield* source.blobs(ids);
      },
    };
  });
  for (const blob of source.blobs())
    if (!buckets.has(blob.bucket)) throw new Error("R2 data has no configured destination bucket");
  return { apps, groups: split };
}

export async function migrateFleet(options: SourceOptions) {
  const { apply, destination, source, fleet } = options;
  if (!process.env.WORKERD_CLUSTER_KEY && !process.env.WORKERD_CLUSTER_KEY_FILE && apply)
    throw new Error("Set WORKERD_CLUSTER_KEY before import");
  const token = process.env.NATIVE_WORKERD_FLEET_OPERATOR_TOKEN;
  if (fleet && apply && (!token || token.length < 32))
    throw new Error("Set the native operator token before publication");
  const configPath = resolve(options.config);
  const host = Bun.JSONC.parse(await readFile(configPath, "utf8")) as HostConfig;
  if (!host.name || !host.main || host.vars?.ENVIRONMENT !== "production")
    throw new Error("Supply an authenticated, prebuilt fleet configuration");
  host.main = resolve(dirname(configPath), host.main);
  if (host.assets) host.assets.directory = resolve(dirname(configPath), host.assets.directory);
  validateWorkerdHostConfig(host);
  workerdNamespaces(host);
  const names = options.names ? JSON.parse(await readFile(options.names, "utf8")) : {};
  if (
    !names ||
    typeof names !== "object" ||
    Array.isArray(names) ||
    Object.values(names).some((v) => typeof v !== "string")
  ) {
    throw new Error("Expected a JSON object mapping celld IDs to names");
  }
  const facetNames = options.facets ? JSON.parse(await readFile(options.facets, "utf8")) : [];
  if (!Array.isArray(facetNames) || facetNames.some((v) => typeof v !== "string" || !v)) {
    throw new Error("Expected a JSON array of facet names");
  }
  const endpoint = process.env.AWS_ENDPOINT_URL_S3 ?? process.env.AWS_ENDPOINT_URL;
  const client = new S3Client({
    endpoint,
    region: process.env.AWS_REGION ?? "us-east-1",
    forcePathStyle:
      process.env.AWS_VIRTUAL_HOSTED_STYLE_REQUEST === "false" ||
      (!!endpoint && process.env.AWS_VIRTUAL_HOSTED_STYLE_REQUEST !== "true"),
  });
  let stage: string | undefined;
  try {
    const { from, to } = migrationStores(client, source, destination);
    stage = await mkdtemp(join(resolve(options.scratch), "artifacts-fleet-import-"));
    if (await to.hasPrefix("")) throw new Error("Use an empty workerd destination prefix");
    const file = join(stage, "objects.sqlite3"),
      before = await snapshot(from, file);
    const previous = await registry(from, host);
    const extracted = await readCelldStore({ source: file, stage, facetNames });
    try {
      const { apps, groups } = splitFleet(extracted, host, names);
      if (
        previous.apps.length !== apps.length ||
        apps.some((a) => !previous.apps.some((b) => b.app === a.app && b.revision === a.revision.id))
      ) {
        throw new Error("The native fleet registry and controller differ. Reconcile in celld before migration.");
      }
      for (const group of groups) checkClusterSource(group.cells);
      if (apps.length && !fleet) throw new Error("Native fleet apps require --fleet");
      const unchanged = async () => {
        if ((await inventory(from)).fingerprint !== before.fingerprint)
          throw new Error("The celld source changed. Discard the incomplete destination and re-snapshot.");
      };
      await unchanged();
      if (!apply) return { applied: false, ...before, apps: apps.length, cells: extracted.cells.length };
      const executable = await ensureWorkerdRuntime({ dataRoot: stage });
      const marker = "artifacts-migration.json";
      await to.put(
        marker,
        { version: 1, state: "importing", source: before.fingerprint, worker: host.name, fleet },
        null,
      );
      const lease = await to.read(marker);
      if (!lease || (await to.keys("")).some((k) => k !== marker))
        throw new Error("The destination changed before migration");
      const results = [];
      for (const [i, group] of groups.entries()) {
        const bucket = fleet ? workerdBucket(destination, group.app?.app) : destination;
        results.push(
          await transferCluster({
            ...group,
            project: stage,
            dataDir: join(stage, String(i)),
            executable,
            clusterBucket: bucket,
            readKvBlob: extracted.readKvBlob,
          }),
        );
      }
      await unchanged();
      if (fleet) {
        const publisher = new WorkerdFleetPublisher(to, host, token!);
        await publisher.publishHost(false, apps);
        const current = await currentPublication(to);
        if (!current || current.value.apps.length !== apps.length)
          throw new Error("Target deployment verification failed");
        for (const entry of current.value.apps) {
          const active = await loadDeployment(to, entry);
          if (!apps.some((a) => a.app === active.app && a.revision.id === active.revision.id))
            throw new Error("Target native app verification failed");
        }
      }
      await unchanged();
      const receipt = {
        version: 1,
        state: "verified",
        identity: storageIdentity(host),
        source: before.fingerprint,
        worker: host.name,
        fleet,
        apps: apps.length,
        results,
      };
      if (fleet) validateFleetReceipt(receipt);
      await to.put(marker, receipt, lease.etag);
      return { applied: true, ...receipt };
    } finally {
      extracted.close();
    }
  } finally {
    client.destroy();
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));
  if ([...args].some((arg) => !["--apply", "--fleet"].includes(arg)))
    throw new Error("Usage: migrate-fleet.ts [--fleet] [--apply]");
  function required(name: string) {
    const value = process.env[name];
    if (!value) throw new Error("Set " + name);
    return value;
  }
  const options = {
    config: required("ARTIFACTS_MIGRATION_CONFIG"),
    source: required("CELLD_BUCKET"),
    destination: required("WORKERD_CLUSTER_BUCKET"),
    scratch: required("ARTIFACTS_MIGRATION_SCRATCH"),
    names: process.env.ARTIFACTS_MIGRATION_NAMES,
    facets: process.env.ARTIFACTS_MIGRATION_FACETS,
    fleet: args.has("--fleet"),
    apply: args.has("--apply"),
  };
  try {
    console.log(JSON.stringify(await migrateFleet(options), null, 2));
  } catch (err) {
    // No source snapshots, app code, config values or SDK response objects in logs.
    console.error(
      "Fleet migration failed. Leave the destination offline.",
      err instanceof SyntaxError ? "Invalid JSON input" : err instanceof Error ? err.message : "Unknown failure",
    );
    process.exitCode = 1;
  }
}
