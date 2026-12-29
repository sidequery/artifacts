import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { validateWorkerdHostConfig, workerdModuleFiles } from "../../src/local/workerd-config";
import { assertCompatibleStorage, storageIdentity } from "../../src/local/host-state";
import { validateDeployment } from "./operator";
import { FleetStore } from "./fleet-store";
import type { NativeDeployment, ProviderResult } from "../../cloudflare/native-worker/types";

export type HostConfig = {
  name: string; main: string; assets?: { directory: string }; vars?: Record<string, string>;
  r2_buckets?: { binding: string; bucket_name?: string }[];
  [key: string]: unknown;
};

type HostRelease = { config: HostConfig; files: Record<string, string> };
type App = { app: string; digest: string; revision: string };
export type Publication = { schema: 1; host: string; apps: App[] };

const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const pointer = "artifacts-workerd/current.json";
const blob = (digest: string) => `artifacts-workerd/blobs/${digest}`;
const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
export const publicationId = (value: Publication) => hash(JSON.stringify(value));

export function validateFleetReceipt(input: unknown) {
  const value = input as Record<string, unknown> | null;
  if (value?.version !== 1 || value.state !== "verified" || value.fleet !== true ||
      typeof value.worker !== "string" || !value.worker || typeof value.source !== "string" || !SHA.test(value.source) ||
      typeof value.apps !== "number" || !Number.isSafeInteger(value.apps) || value.apps < 0 ||
      !Array.isArray(value.results) || value.results.length !== value.apps + 1 ||
      value.results.some(result => ["cells", "facets", "blobs", "kv", "rows", "alarms"].some(
        key => !Number.isSafeInteger(result?.[key]) || result[key] < 0,
      ))) throw new Error("Incomplete migration or incompatible workerd deployment. Do not start a native fleet here.");
  return { worker: value.worker, apps: value.apps };
}

export async function requireFleetMigrationComplete(store: FleetStore) {
  const marker = await store.json<unknown>("artifacts-migration.json");
  if (!marker) return;
  const receipt = validateFleetReceipt(marker.value);
  const current = await currentPublication(store);
  if (!current || current.value.apps.length < receipt.apps ||
      (await hostRelease(store, current.value.host)).config.name !== receipt.worker)
    throw new Error("The imported fleet does not match its migration receipt");
}

export function workerdBucket(bucket: string, app?: string) {
  if (app !== undefined && !UUID.test(app)) throw new Error("Invalid native app ID");
  return `${bucket.replace(/\/$/, "")}/artifacts-workerd/state/${app ? "apps/" + app : "host"}`;
}

export function authorized(header: string | undefined | null, token: string) {
  return token.length >= 32 && !!header &&
    timingSafeEqual(Buffer.from(hash(header)), Buffer.from(hash(`Bearer ${token}`)));
}

export async function currentPublication(store: FleetStore) {
  const current = await store.json<Publication>(pointer);
  if (!current) return;
  const { value } = current;
  if (value?.schema !== 1 || !SHA.test(value.host) || !Array.isArray(value.apps) ||
      value.apps.some(app => !UUID.test(app.app) || !SHA.test(app.digest) || !SHA.test(app.revision)) ||
      new Set(value.apps.map(app => app.app)).size !== value.apps.length) {
    throw new Error("Invalid workerd fleet publication");
  }
  return current;
}

async function load(store: FleetStore, digest: string) {
  if (!SHA.test(digest)) throw new Error("Invalid fleet digest");
  const file = await store.read(blob(digest));
  if (!file || hash(file.body) !== digest) throw new Error("Missing or corrupt fleet content");
  return file.body;
}

export async function loadDeployment(store: FleetStore, app: App) {
  const input = validateDeployment(JSON.parse(new TextDecoder().decode(await load(store, app.digest))));
  if (input.app !== app.app || input.revision.id !== app.revision)
    throw new Error("Fleet app identity mismatch");
  return input;
}

async function hostRelease(store: FleetStore, digest: string): Promise<HostRelease> {
  return JSON.parse(new TextDecoder().decode(await load(store, digest)));
}

async function releaseHistory(directory: string): Promise<string[]> {
  try {
    const ids = JSON.parse(await readFile(join(directory, "history.json"), "utf8"));
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !SHA.test(id))) throw new Error("Invalid release history");
    return ids;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

/** Release directories contain reproducible code only. Runtime data lives outside them. */
export async function retainFleetRelease(directory: string, digest: string) {
  const history = await releaseHistory(directory);
  const keep = [digest, ...history.filter(id => id !== digest)].slice(0, 2);
  if (JSON.stringify(keep) !== JSON.stringify(history)) {
    const tmp = join(directory, randomUUID() + ".tmp");
    await writeFile(tmp, JSON.stringify(keep), { mode: 0o600, flag: "wx" });
    await rename(tmp, join(directory, "history.json"));
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && SHA.test(entry.name) && !keep.includes(entry.name))
      await rm(join(directory, entry.name), { recursive: true, force: true });
  }
}

export async function materializeHost(store: FleetStore, digest: string, project: string) {
  const { config, files } = await hostRelease(store, digest);
  const previous = (await releaseHistory(dirname(project))).filter(id => id !== digest);
  for (const [name, id] of Object.entries(files)) {
    if (!/^(code|assets)\//.test(name) || name.includes("\\") ||
        name.split("/").some(segment => !segment || segment === "." || segment === ".."))
      throw new Error("Invalid fleet asset path");
    const path = join(project, name);
    try {
      if (hash(await readFile(path)) === id) continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = path + "." + randomUUID() + ".part";
    try {
      let reused = false;
      for (const old of previous) {
        const source = join(dirname(project), old, name);
        try {
          if (hash(await readFile(source)) !== id) continue;
          await link(source, tmp);
          reused = true;
          break;
        } catch (error) {
          if (!["ENOENT", "EXDEV", "EPERM", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code!)) throw error;
        }
      }
      // A repaired release may still share an inode with the live release.
      // Replace the directory entry without ever truncating a linked file.
      if (!reused) await writeFile(tmp, await load(store, id), { mode: 0o600, flag: "wx" });
      await rename(tmp, path);
    } finally { await rm(tmp, { force: true }); }
  }
  return config;
}

// workerd deploy cannot publish Workers with R2, D1, queue and loader bindings.
// A pointer atomically selects the complete host and private app configurations.
// The app order is append-only and fixes the per-node cluster port allocation.
export class WorkerdFleetPublisher {
  constructor(
    private readonly store: FleetStore,
    private readonly host: HostConfig,
    private readonly token: string,
    private readonly adopt?: (publication: string, scope: "host" | "app") => Promise<void>,
  ) {
    if (token.length < 32) throw new Error("Missing workerd fleet token");
  }

  private async save(data: Uint8Array) {
    const id = hash(data);
    await this.store.putImmutable(blob(id), data);
    return id;
  }

  private async commit(next: Publication, expected: string | null, wait: boolean, scope: "host" | "app") {
    await this.store.put(pointer, next, expected);
    const publication = publicationId(next);
    if (wait) await this.adopt?.(publication, scope);
    return publication;
  }

  private async stageApp(deployment: NativeDeployment): Promise<App> {
    const digest = await this.save(Buffer.from(JSON.stringify(deployment)));
    return { app: deployment.app, digest, revision: deployment.revision.id };
  }

  async publishHost(wait = true, imported?: NativeDeployment[]) {
    validateWorkerdHostConfig(this.host);
    if (!imported) await requireFleetMigrationComplete(this.store);
    const current = await currentPublication(this.store);
    if (current) {
      if (imported) throw new Error("Cannot replace an existing publication during migration");
      const old = await hostRelease(this.store, current.value.host);
      assertCompatibleStorage(storageIdentity(old.config), storageIdentity(this.host));
    } else if (await this.store.hasPrefix("deploy/") || await this.store.hasPrefix("cells/") ||
               await this.store.hasPrefix("v1/") || (!imported && await this.store.hasPrefix("artifacts-workerd/state/"))) {
      throw new Error("Existing runtime data found. Migrate to a separate workerd fleet prefix.");
    }
    const files: Record<string, string> = {};
    const collectAssets = async (source: string, prefix: string) => {
      for (const item of (await readdir(source, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const path = join(source, item.name), name = prefix + "/" + item.name;
        if (item.isDirectory()) {
          await collectAssets(path, name);
        } else if (item.isFile()) {
          files[name] = await this.save(await readFile(path));
        }
      }
    };
    for (const path of await workerdModuleFiles(this.host.main)) {
      files["code/" + relative(dirname(this.host.main), path)] = await this.save(await readFile(path));
    }
    const main = "code/" + basename(this.host.main);
    if (!files[main]) throw new Error("Expected the prebuilt host Worker");
    if (this.host.assets) await collectAssets(this.host.assets.directory, "assets");
    const config: HostConfig = {
      ...this.host, main,
      ...(this.host.assets ? { assets: { ...this.host.assets, directory: "assets" } } : {}),
      vars: { ...this.host.vars, ARTIFACTS_RUNTIME: "workerd", NATIVE_CELLD_FLEET_OPERATOR_TOKEN: this.token },
    };
    const host = await this.save(Buffer.from(JSON.stringify({ config, files })));
    // An offline import publishes only after all content and data are present.
    // A retry after an interrupted upload may reuse matching immutable blobs.
    const apps = current?.value.apps ?? [];
    for (const input of imported ?? []) {
      const deployment = validateDeployment(input);
      if (apps.some(entry => entry.app === deployment.app)) throw new Error("Duplicate native app in fleet import");
      apps.push(await this.stageApp(deployment));
    }
    const publication = await this.commit(
      { schema: 1, host, apps }, current?.etag ?? null, wait, "host",
    );
    return { ok: true, publication };
  }

  async deploy(input: NativeDeployment): Promise<ProviderResult> {
    await requireFleetMigrationComplete(this.store);
    const deployment = validateDeployment(input);
    const current = await currentPublication(this.store);
    if (!current) throw new Error("Publish the managed host before native apps");
    const apps = current.value.apps.slice();
    const index = apps.findIndex(app => app.app === deployment.app);
    if (index >= 0) {
      const previous = await loadDeployment(this.store, apps[index]!);
      for (const [name, old] of Object.entries(previous.resources)) {
        const next = deployment.resources[name];
        if (!next || old.id !== next.id || old.type !== next.type)
          throw new Error("Cannot discard or replace a native resource identity");
      }
    }
    apps[index < 0 ? apps.length : index] = await this.stageApp(deployment);
    await this.commit({ ...current.value, apps }, current.etag, true, "app");
    return { revision: deployment.revision.id, endpoint: `https://native-app.internal/${deployment.app}/` };
  }
}
