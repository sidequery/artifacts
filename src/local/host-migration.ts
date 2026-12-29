import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { artifactDataRoot, CELLD_VERSION } from "./celld-runtime";
import { importHostKv } from "./celld-kv";
import { readCelldStore } from "./celld-reader";
import { assertCompatibleStorage, checkSidecars, storeHash, hostConfig, hostPaths, lockHost, readReceipt, resolveCelldNames, storageIdentity, storeStamp, type HostSettings } from "./host-state";
import { writeWorkerdConfig } from "./workerd-config";
import { importWorkerdStore } from "./workerd-import";
import { ensureWorkerdRuntime, WORKERD_VERSION } from "./workerd-runtime";

async function requireAbsent(path: string) {
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw new Error("A workerd destination already exists. Refusing to replace it.");
}

async function stableSource(store: string, stamp: string) {
  await checkSidecars(store);
  if (stamp !== await storeStamp(store)) throw new Error("The celld source changed. Stop all writers and retry from a consistent backup.");
}

async function flush(path: string) {
  const file = await open(path, "r");
  try { await file.sync(); } finally { await file.close(); }
}

export type MigrationOptions = Pick<HostSettings, "stateDir" | "config"> & {
  check?: boolean;
  names?: string;
  signal?: AbortSignal;
};

// Only a completed import contains a receipt. Its directory rename is the
// cutover point. A failed or interrupted import cannot select a partial store.
export async function migrateHost(options: MigrationOptions) {
  const paths = hostPaths(options.stateDir);
  if (!existsSync(paths.store)) throw new Error(`No celld object store at ${paths.store}`);
  const release = lockHost(paths.project);
  try {
    await requireAbsent(paths.data);
    await requireAbsent(paths.selected);
    const stamp = await storeStamp(paths.store);
    await stableSource(paths.store, stamp);
    const { config } = await hostConfig(paths, options.config);
    const oldFile = join(paths.project, "wrangler.jsonc");
    if (!paths.container && existsSync(oldFile)) {
      const old = (await hostConfig(paths, oldFile, true)).config;
      assertCompatibleStorage(storageIdentity(old), storageIdentity(config));
      if (!options.config && existsSync(join(paths.project, ".dev.vars"))) {
        throw new Error("The source uses .dev.vars. Supply --config with the original deployment settings.");
      }
    }
    const names = options.names ? JSON.parse(await readFile(options.names, "utf8")) : {};
    if (!names || typeof names !== "object" || Array.isArray(names)) throw new Error("--names must contain a JSON object");
    const stage = await mkdtemp(join(paths.project, ".artifacts-import-"));
    try {
      const dataDir = join(stage, "data");
      // Resolve every referenced module and asset before publishing. This never
      // executes user code or fires the source installation's overdue alarms.
      await writeWorkerdConfig({ project: stage, dataDir: join(stage, "preflight"), config, port: 4786 });
      const source = await readCelldStore({ source: paths.store, stage });
      try {
        const cells = source.cells.filter(c => c.className !== "__KvNamespace");
        const kv = source.cells.filter(c => c.className === "__KvNamespace");
        resolveCelldNames(cells, config, names);
        const executable = await ensureWorkerdRuntime({ dataRoot: artifactDataRoot(), signal: options.signal, notify: message => console.error(message) });
        const counts = await importWorkerdStore({
          project: stage, dataDir, config, executable, cells, blobs: source.blobs, signal: options.signal,
        });
        counts.kv += await importHostKv({ project: stage, dataDir, config, executable, cells: kv, readKvBlob: source.readKvBlob, signal: options.signal });
        const result = { ok: true, checked: true, migrated: !options.check, counts, source: paths.store, destination: paths.data };
        await stableSource(paths.store, stamp);
        options.signal?.throwIfAborted();
        if (options.check) return result;
        const id = randomUUID(), digest = await storeHash(paths.store);
        const databases = (await readdir(dataDir, { recursive: true })).filter(file => /\.(sqlite|facets)$/.test(file)).sort();
        const receipt = join(dataDir, "artifacts-migration.json");
        await writeFile(receipt, JSON.stringify({
          version: 1, id, digest, databases, source: stamp, identity: storageIdentity(config), custom: !!options.config,
          celld: CELLD_VERSION, workerd: WORKERD_VERSION, importedAt: new Date().toISOString(), counts,
        }) + "\n", { flag: "wx", mode: 0o600 });
        await flush(receipt);
        await flush(dataDir);
        await requireAbsent(paths.data);
        options.signal?.throwIfAborted();
        await stableSource(paths.store, stamp);
        await rename(dataDir, paths.data);
        const selected = join(stage, "selected.json");
        await writeFile(selected, JSON.stringify({ version: 1, id }), { mode: 0o600, flag: "wx" });
        await flush(selected);
        await rename(selected, paths.selected);
        await flush(paths.project);
        return result;
      } finally { source.close(); }
    } finally { await rm(stage, { recursive: true, force: true }); }
  } finally { release(); }
}

export async function rollbackHost(stateDir?: string) {
  const paths = hostPaths(stateDir);
  const release = lockHost(paths.project);
  try {
    const receipt = await readReceipt(paths);
    if (!(await lstat(paths.data)).isDirectory()) throw new Error("Invalid workerd state directory");
    const stamp = await storeStamp(paths.store);
    await checkSidecars(paths.store);
    if (await storeHash(paths.store) !== receipt.digest) throw new Error("The original celld data has changed. Refusing to roll back.");
    await stableSource(paths.store, stamp);
    const retained = paths.data + ".retained-" + randomUUID();
    // Until the data move, the receipt still selects workerd if interrupted.
    await rm(paths.selected, { force: true });
    await rename(paths.data, retained);
    await flush(paths.project);
    return { ok: true, runtime: "celld", retained, warning: "Later workerd writes remain in the retained directory. They were not applied to celld. Reconcile any scheduled work before restarting." };
  } finally { release(); }
}
