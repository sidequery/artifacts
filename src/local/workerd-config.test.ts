import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { workerdModuleFiles, workerdNamespaces, writeWorkerdConfig } from "./workerd-config";
import { ensureWorkerdRuntime } from "./workerd-runtime";

const directories: string[] = [];
afterEach(async () => {
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "workerd-config-"));
  directories.push(root);
  const project = join(root, "private state");
  const dataDir = join(project, "data");
  await mkdir(project);
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "assets", "index.html"), "gallery");
  await writeFile(join(root, "worker.js"), 'export { default } from "./handler.js";');
  await writeFile(join(root, "handler.js"), "export default { fetch() { return new Response('ok'); } };");
  await writeFile(join(root, "sampler.js"), "invalid unrelated JavaScript");
  return { root, project, dataDir, config: { main: "../worker.js", name: "canvas" } };
}

test("workerd preserves storage through class renames and keeps reused names separate", () => {
  const classes = workerdNamespaces({ name: "canvas", migrations: [
    { new_sqlite_classes: ["Original", "Removed"] },
    { renamed_classes: [{ from: "Original", to: "Retained" }], deleted_classes: ["Removed"] },
    { new_sqlite_classes: ["Original", "Removed"] },
  ] });
  expect(classes.get("Retained")).toEqual({ uniqueKey: "canvas-Original", enableSql: true });
  expect(classes.get("Original")?.uniqueKey).toBe("canvas-Original~1");
  expect(classes.get("Removed")?.uniqueKey).toBe("canvas-Removed~1");
  expect(() => workerdNamespaces({ name: "../invalid", migrations: [{ new_sqlite_classes: ["Test"] }] })).toThrow();
  expect(() => workerdNamespaces({ migrations: [{ renamed_classes: [{ from: "Missing", to: "New" }] }] })).toThrow();
});

test("the prebuilt graph follows relative imports once, excluding unrelated files", async () => {
  const { root } = await fixture();
  await writeFile(join(root, "handler.js"), 'import "./worker.js"; import wasm from "./example.wasm"; export default wasm;');
  await writeFile(join(root, "example.wasm"), new Uint8Array(8));
  expect(await workerdModuleFiles(join(root, "worker.js"))).toEqual(["worker.js", "handler.js", "example.wasm"].map(name => join(root, name)));
  await writeFile(join(root, "handler.js"), 'import "../external.js";');
  await expect(workerdModuleFiles(join(root, "worker.js"))).rejects.toThrow("Invalid prebuilt Worker module");
});

test("workerd config stays private, avoids unchanged rewrites, and rejects conflicting bindings", async () => {
  const { project, dataDir, config } = await fixture();
  const options = { project, dataDir, port: 4786, config: { ...config, vars: { secret: "private" } } };
  const path = await writeWorkerdConfig(options);
  const original = await stat(path);
  expect(original.mode & 0o777).toBe(0o600);
  expect((await stat(await writeWorkerdConfig(options))).ino).toBe(original.ino);
  await expect(writeWorkerdConfig({ ...options, config: { ...options.config, worker_loaders: [{ binding: "secret" }] } })).rejects.toThrow("Duplicate");
  await expect(writeWorkerdConfig({ ...options, samplerOrigin: "http://10.0.0.1:4788" })).rejects.toThrow("loopback");
  await expect(writeWorkerdConfig({ ...options, config: { ...config, queues: { consumers: [{ queue: "q" }] } } })).rejects.toThrow("queues.consumers");
  await expect(writeWorkerdConfig({ ...options, config: { ...config, services: [{ binding: "OTHER", service: "other" }] } })).rejects.toThrow("services");
  for (const origin of ["https://*.example.org", "file:///foo", "http://user@localhost", "http://localhost/..", "http://localhost?query"]) {
    await expect(writeWorkerdConfig({ ...options, config: { ...config, artifacts_workerd: { private_origins: [origin] } } })).rejects.toThrow("exact HTTP");
  }
  await expect(writeWorkerdConfig({ ...options, config: { ...config, artifacts_workerd: { forwarded_proto_header: "Host" } } })).rejects.toThrow("X-Forwarded-Proto");
  expect((await stat(path)).ino).toBe(original.ino);
});

test.skipIf(process.env.WORKERD_INTEGRATION !== "1")("the pinned runtime serves built-in bindings and only the configured sampler path", async () => {
  const { root, project, dataDir, config } = await fixture();
  const executable = process.env.WORKERD_BIN ? resolve(process.env.WORKERD_BIN)
    : await ensureWorkerdRuntime({ dataRoot: join(import.meta.dir, "../../.artifacts/test-runtimes") });
  await writeFile(join(root, "handler.js"), `export default { async fetch(request, env) {
    if (new URL(request.url).pathname === "/health") return new Response("ready");
    await env.FILES.put("fixture", "uploaded");
    await env.CACHE.put("fixture", "saved");
    const db = await env.AUTH_DB.prepare("select 42 as answer").first("answer");
    const html = await env.ASSETS.fetch("https://assets.invalid/index.html");
    const worker = env.LOADER.get("hello", () => ({
      compatibilityDate: "2026-09-06", mainModule: "index.js",
      modules: { "index.js": "export default { fetch() { return new Response('loaded'); } };" }
    }));
    const result = await worker.getEntrypoint().fetch("https://dynamic.invalid/");
    const metrics = await fetch(env.SYSTEM_STATS_URL);
    const discovery = await fetch(new URL("/.well-known/openid-configuration", env.PROVIDER));
    let denied;
    try { denied = !(await fetch(new URL("/other", env.SYSTEM_STATS_URL))).ok; }
    catch { denied = true; }
    return Response.json([await html.text(), await (await env.FILES.get("fixture")).text(), await env.CACHE.get("fixture"),
      db, await result.text(), await metrics.text(), denied, await discovery.text(), new URL(request.url).protocol]);
  }};`);
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  const sampler = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("metrics") });
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("provider") });
  try {
    const path = await writeWorkerdConfig({ project, dataDir, port, config: {
      ...config, vars: { SYSTEM_STATS_URL: new URL("/metrics", sampler.url).href, PROVIDER: provider.url.origin },
      artifacts_workerd: { private_origins: [provider.url.origin], forwarded_proto_header: "X-Forwarded-Proto" },
      assets: { binding: "ASSETS", directory: "../assets", html_handling: "none", run_worker_first: true },
      worker_loaders: [{ binding: "LOADER" }], r2_buckets: [{ binding: "FILES", bucket_name: "test-files" }],
      kv_namespaces: [{ binding: "CACHE", id: "test-kv" }], d1_databases: [{ binding: "AUTH_DB", database_id: "test-auth" }],
    } });
    const process = Bun.spawn([executable, "serve", "--experimental", path], { cwd: project, stdout: "ignore", stderr: "inherit" });
    try {
      const origin = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && process.exitCode === null) {
        const response = await fetch(origin + "/health", { signal: AbortSignal.timeout(500) }).catch(() => null);
        if (response?.ok && await response.text() === "ready") break;
        await Bun.sleep(100);
      }
      const response = await fetch(origin + "/check", { signal: AbortSignal.timeout(5000), headers: { "X-Forwarded-Proto": "https" } });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(["gallery", "uploaded", "saved", 42, "loaded", "metrics", true, "provider", "https:"]);
    } finally {
      if (process.exitCode === null) process.kill("SIGTERM");
      await process.exited;
    }
  } finally { sampler.stop(true); provider.stop(true); }
}, 30_000);
