import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";

// workerd v1.20261225.1 requires its native config format for workerLoader.
// Match its Wrangler translator's namespace keys and bundled service contracts:
// src/workerd/server/cli/{project,wrangler}.rs and server/{r2/r2,d1/d1}.js.
type Config = Record<string, any>;
export type WorkerdConfigOptions = {
  project: string;
  config: Config;
  dataDir: string;
  port: number;
  host?: string;
  samplerOrigin?: string;
  fleetRouterOrigin?: string;
  cluster?: boolean;
  allowLoopbackForTests?: boolean;
};

function quote(value: string): string {
  if (typeof value !== "string" || value.includes("\0")) throw new Error("Expected a workerd text value without NUL");
  return JSON.stringify(value);
}
const json = (value: unknown) => quote(JSON.stringify(value));
const service = (name: string, body: string) => `(name = ${quote(name)}, ${body})`;
const disk = (name: string, path: string) => service(name, `disk = (path = ${quote(path)}, writable = true)`);

export function workerdNamespaceKey(workerName: string, className: string): string {
  if (![workerName, className].every(s => typeof s === "string" && /^[\w.$~-]+$/.test(s) && s !== "." && s !== "..")) {
    throw new Error("Invalid workerd namespace");
  }
  return `${workerName}-${className}`;
}

export function workerdNamespaces(config: Config) {
  const classes = new Map<string, { uniqueKey: string; enableSql: boolean }>();
  const used = new Set<string>();
  function add(name: string, enableSql: boolean) {
    if (classes.has(name)) throw new Error(`Duplicate Durable Object class ${name}`);
    const base = workerdNamespaceKey(config.name ?? "canvas", name);
    let uniqueKey = base;
    for (let n = 1; used.has(uniqueKey); n++) uniqueKey = `${base}~${n}`;
    used.add(uniqueKey);
    classes.set(name, { uniqueKey, enableSql });
  }
  // A renamed class keeps its original database. Reusing a deleted name
  // allocates a new namespace, exactly as in workerd's Wrangler support.
  for (const migration of config.migrations ?? []) {
    if (migration.transferred_classes?.length) throw new Error("Cross-Worker migrations require an explicit storage transfer");
    for (const name of migration.deleted_classes ?? []) {
      if (!classes.delete(name)) throw new Error(`Unknown deleted Durable Object class ${name}`);
    }
    for (const { from, to } of migration.renamed_classes ?? []) {
      const saved = classes.get(from);
      if (!saved || classes.has(to)) throw new Error(`Invalid Durable Object rename ${from} to ${to}`);
      classes.delete(from);
      classes.set(to, saved);
    }
    for (const name of migration.new_classes ?? []) add(name, false);
    for (const name of migration.new_sqlite_classes ?? []) add(name, true);
  }
  for (const { class_name, script_name } of config.durable_objects?.bindings ?? []) {
    if (script_name && script_name !== config.name) throw new Error("External Durable Object classes are unsupported");
    if (!classes.has(class_name)) add(class_name, true);
  }
  return classes;
}

// Follow only the prebuilt graph. Custom installations can keep the sampler,
// activation scripts and other unrelated files beside the Worker.
const moduleKinds: Record<string, string> = {
  ".js": "esModule", ".mjs": "esModule", ".cjs": "commonJsModule",
  ".wasm": "wasm", ".html": "text", ".txt": "text", ".bin": "data", ".json": "json",
};

export async function workerdModuleFiles(main: string): Promise<string[]> {
  const file = resolve(main);
  if (!/\.m?js$/.test(file) || !(await stat(file)).isFile()) throw new Error("Expected a prebuilt workerd ES module");
  const dir = dirname(file);
  const scanner = new Bun.Transpiler({ loader: "js" });
  const files = new Set([file]);
  for (const path of files) {
    const name = relative(dir, path);
    const kind = moduleKinds[extname(name)];
    if (name.startsWith("../") || !kind) throw new Error(`Invalid prebuilt Worker module ${name}`);
    if (kind === "esModule" || kind === "commonJsModule") {
      for (const dep of scanner.scanImports(await readFile(path))) {
        if (dep.path.startsWith("./") || dep.path.startsWith("../")) files.add(resolve(dirname(path), dep.path));
      }
    } else if (!(await stat(path)).isFile()) throw new Error(`Missing Worker module ${name}`);
  }
  return [...files];
}

async function optionalText(path: string) {
  try { return await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function loopback(url: URL) {
  return url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    && !url.username && !url.password && !url.search && !url.hash;
}

function privateOrigin(value: unknown): URL {
  // Accept just an origin, never a path (including paths normalized to "/"),
  // a credential, or a wildcard. The protocol and port are part of the grant.
  if (typeof value === "string" && /^https?:\/\/[^\\/?#@*\s]+\/?$/.test(value)) {
    const url = URL.parse(value);
    if (url && !url.username && !url.password) return url;
  }
  throw new Error("artifacts_workerd.private_origins requires exact HTTP or HTTPS origins");
}

// This generator serves the host. Native apps have their own workerd Wrangler
// projects for resources such as queues and cron triggers. Never silently
// drop those declarations from a custom host or a migrated installation.
export function validateWorkerdHostConfig(config: Config): void {
  const settings = config.artifacts_workerd;
  if (settings !== undefined) {
    if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
        Object.keys(settings).some(key => !["forwarded_proto_header", "private_origins"].includes(key))) {
      throw new Error("Invalid artifacts_workerd settings");
    }
    if (settings.forwarded_proto_header !== undefined && settings.forwarded_proto_header !== "X-Forwarded-Proto") {
      throw new Error("artifacts_workerd.forwarded_proto_header must be X-Forwarded-Proto");
    }
    if (settings.private_origins !== undefined) {
      if (!Array.isArray(settings.private_origins)) throw new Error("artifacts_workerd.private_origins must be an array");
      settings.private_origins.forEach(privateOrigin);
    }
  }
  const unsupported = {
    services: config.services,
    workflows: config.workflows,
    "queues.producers": config.queues?.producers,
    "queues.consumers": config.queues?.consumers,
    "triggers.crons": config.triggers?.crons,
    exports: config.exports,
  };
  for (const [field, value] of Object.entries(unsupported)) {
    if (value != null && Object.keys(value).length) {
      throw new Error(`Unsupported workerd host field ${field}. Use a native Worker for separate platform resources.`);
    }
  }
}

// Retain the trusted host's existing fetch() contracts without giving all
// Workers a private network binding. Each external service pins a single port.
function hostOutbound(options: WorkerdConfigOptions, services: string[]) {
  const vars = options.config.vars ?? {};
  const routes: { origin: string; binding: string; paths: string[] }[] = [];
  function addRoute(url: URL, paths: string[]) {
    const binding = `target${routes.length}`;
    const transport = url.protocol === "https:" ? "https = (options = (), tlsOptions = (trustBrowserCas = true))" : "http = ()";
    services.push(service(binding, `external = (address = ${quote(url.host)}, ${transport})`));
    routes.push({ origin: url.origin, binding, paths });
  }
  function route(raw: unknown, paths: string[], strict = false) {
    if (raw === undefined || raw === "") return;
    const url = new URL(String(raw));
    if (!strict && url.protocol === "https:") return;
    if (!loopback(url)) throw new Error("Expected a loopback HTTP endpoint");
    addRoute(url, paths);
  }
  route(vars.RUNNER_STATUS_URL, ["/api/status", "/api/status/history", "/api/status/system"]);
  route(options.samplerOrigin ?? vars.SYSTEM_STATS_URL, ["/metrics"], true);
  route(vars.NATIVE_CELLD_OPERATOR_URL, ["/deploy", "/apps/"]);
  if (!options.fleetRouterOrigin && vars.NATIVE_CELLD_FLEET_OPERATOR_URL) {
    const endpoint = new URL(vars.NATIVE_CELLD_FLEET_OPERATOR_URL);
    route(endpoint, [new URL("deploy", endpoint).pathname]);
  }
  for (const value of options.config.artifacts_workerd?.private_origins ?? []) addRoute(privateOrigin(value), ["/"]);
  if (!routes.length) return "internet";
  const proxy = `export default {fetch(request, env) {
    const url = new URL(request.url);
    for (const route of env.routes) {
      if (url.origin === route.origin && route.paths.some(path =>
          path.endsWith("/") ? url.pathname.startsWith(path) : url.pathname === path)) {
        return env[route.binding].fetch(request);
      }
    }
    return fetch(request);
  }};`;
  const bindings = routes.map(({ binding }) => service(binding, `service = ${quote(binding)}`));
  bindings.push(service("routes", `json = ${json(routes)}`));
  services.push(service("host-outbound", `worker = (compatibilityDate = "2026-01-01",
    modules = [(name = "outbound.js", esModule = ${quote(proxy)})], bindings = [${bindings}])`));
  return "host-outbound";
}

export async function writeWorkerdConfig(options: WorkerdConfigOptions): Promise<string> {
  const { config, port, host = "127.0.0.1" } = options;
  validateWorkerdHostConfig(config);
  const project = resolve(options.project);
  const storage = resolve(options.dataDir);
  const name = config.name ?? "canvas";
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid workerd port");
  const main = resolve(project, config.main);
  const modules = (await workerdModuleFiles(main)).map(path =>
    `(name = ${quote(relative(dirname(main), path))}, ${moduleKinds[extname(path)]} = embed ${quote(relative(project, path))})`);
  const services = [disk("do-storage", storage)];
  const bindings = new Map<string, string>();
  function bind(key: string, value: string) {
    if (bindings.has(key)) throw new Error(`Duplicate workerd binding ${key}`);
    bindings.set(key, service(key, value));
  }
  for (const [key, raw] of Object.entries(config.vars ?? {})) {
    const value = key === "ARTIFACTS_RUNTIME" && raw === "celld" ? "workerd" : raw;
    bind(key, typeof value === "string" ? `text = ${quote(value)}` : `json = ${json(value)}`);
  }
  for (const key of config.secrets?.required ?? []) bind(key, `fromEnvironment = ${quote(key)}`);
  for (const { binding } of config.worker_loaders ?? []) bind(binding, "workerLoader = ()");
  for (const { name, class_name } of config.durable_objects?.bindings ?? []) {
    bind(name, `durableObjectNamespace = ${quote(class_name)}`);
  }
  const namespaces = [...workerdNamespaces(config)].map(([className, { uniqueKey, enableSql }]) =>
    `(className = ${quote(className)}, uniqueKey = ${quote(uniqueKey)}, enableSql = ${enableSql})`);

  if (config.r2_buckets?.length) {
    services.push(service("r2-blobs", 'bucket = (path = "r2", localDisk = "do-storage")'));
    services.push(service("r2", `worker = (compatibilityDate = "2026-01-01",
      modules = [(name = "r2.js", bundled = "/workerd/r2.js")],
      bindings = [(name = "BLOBS", service = "r2-blobs")])`));
    for (const { binding, bucket_name } of config.r2_buckets) {
      bind(binding, `r2Bucket = (name = "r2", props = (json = ${json({ bucket: bucket_name ?? binding })}))`);
    }
  }
  if (config.kv_namespaces?.length) {
    const kv = join(storage, "kv");
    const blobs = join(kv, options.cluster ? "blob-cache" : "blobs");
    await mkdir(blobs, { recursive: true, mode: 0o700 });
    services.push(disk("kv-storage", kv));
    services.push(disk(options.cluster ? "kv-blob-cache" : "kv-blobs", blobs));
    if (options.cluster) services.push(service("kv-blobs", 'bucket = (path = "kv")'));
    const extra = options.cluster ? ', (name = "BLOB_CACHE", service = "kv-blob-cache"), (name = "CLUSTERED", json = "true")' : "";
    services.push(service("kv", `worker = (compatibilityDate = "2026-01-01",
      modules = [(name = "kv.js", bundled = "/workerd/kv.js")],
      durableObjectNamespaces = [(className = "KVNamespace", uniqueKey = "KVNamespace", enableSql = true)],
      durableObjectStorage = (localDisk = "kv-storage"),
      bindings = [(name = "SHARD", durableObjectNamespace = "KVNamespace"), (name = "BLOBS", service = "kv-blobs")${extra}])`));
    for (const { binding, id } of config.kv_namespaces) {
      bind(binding, `kvNamespace = (name = "kv", props = (json = ${json({ namespace: id ?? binding })}))`);
    }
  }
  if (config.d1_databases?.length) {
    const d1 = join(storage, "d1");
    await mkdir(d1, { recursive: true, mode: 0o700 });
    services.push(disk("d1-storage", d1));
    services.push(service("d1", `worker = (compatibilityDate = "2026-01-01",
      modules = [(name = "d1.js", bundled = "/workerd/d1.js")],
      durableObjectNamespaces = [(className = "D1Database", uniqueKey = "D1Database", enableSql = true)],
      durableObjectStorage = (localDisk = "d1-storage"),
      bindings = [(name = "DATABASE", durableObjectNamespace = "D1Database")])`));
    for (const { binding, database_id, preview_database_id } of config.d1_databases) {
      const props = json({ database: preview_database_id ?? database_id ?? binding });
      bind(binding, `wrapped = (moduleName = "cloudflare-internal:d1-api",
        innerBindings = [(name = "fetcher", service = (name = "d1", props = (json = ${props})))])`);
    }
  }
  if (config.assets) {
    const { directory, binding, html_handling, not_found_handling, base_path, run_worker_first } = config.assets;
    const path = resolve(project, directory);
    if (!(await stat(path)).isDirectory()) throw new Error("Missing Artifacts asset directory");
    const settings = { html_handling, not_found_handling, base_path, run_worker_first,
      headers: await optionalText(join(path, "_headers")), redirects: await optionalText(join(path, "_redirects")),
      ignore: await optionalText(join(path, ".assetsignore")) };
    services.push(service("assets", `assets = (path = ${quote(path)}, config = ${json(settings)}, userWorker = ${quote(name)})`));
    if (binding) bind(binding, 'service = (name = "assets", entrypoint = "AssetWorker")');
  }
  if (options.fleetRouterOrigin) {
    const url = new URL(options.fleetRouterOrigin);
    if (!loopback(url) || url.hostname !== "127.0.0.1" || url.pathname !== "/") throw new Error("Invalid Workerd fleet router origin");
    services.push(service("fleet-router", `external = (address = ${quote(url.host)}, http = ())`));
    bind("ARTIFACTS_NATIVE_ROUTER", 'service = "fleet-router"');
  }
  if (options.allowLoopbackForTests) {
    if (process.env.NODE_ENV !== "test") throw new Error("Loopback fixtures are available only in tests");
    services.push(service("internet", 'network = (allow = ["public", "127.0.0.1/32"], tlsOptions = (trustBrowserCas = true))'));
  }
  const outbound = hostOutbound(options, services);
  services.push(service(name, `worker = (
    compatibilityDate = ${quote(config.compatibility_date ?? "2026-09-06")},
    compatibilityFlags = [${(config.compatibility_flags ?? []).map(quote)}],
    modules = [${modules}], bindings = [${[...bindings.values()]}],
    durableObjectNamespaces = [${namespaces}], durableObjectStorage = (localDisk = "do-storage"),
    globalOutbound = ${quote(outbound)}
  )`));
  // Only enable behind an ingress that overwrites the header on every request.
  const header = config.artifacts_workerd?.forwarded_proto_header;
  const http = header ? `(forwardedProtoHeader = ${quote(header)})` : "()";
  const source = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [${services.join(",\n    ")}],
  sockets = [(name = "http", address = ${quote(`${host}:${port}`)}, http = ${http}, service = ${quote(config.assets ? "assets" : name)})]
);
`;
  await mkdir(storage, { recursive: true, mode: 0o700 });
  const path = join(project, "workerd.capnp");
  if (await optionalText(path) !== source) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, source, { flag: "wx", mode: 0o600 });
    try { await rename(temporary, path); }
    catch (error) { await unlink(temporary); throw error; }
  }
  return path;
}
