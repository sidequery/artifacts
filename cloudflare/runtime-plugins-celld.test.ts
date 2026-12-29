import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { prepareCelldConfig } from "../scripts/prepare-celld";
import { nativeRuntime, reservePort, startNativeRuntime, type RunningNative } from "../e2e/native-runtime";

const root = resolve(import.meta.dir, "..");
const enabled = nativeRuntime === "workerd" || process.env.CELLD_INTEGRATION === "1";
const nativeTest = enabled ? test : test.skip;
const plugins = { binding: "PLUGINS", bucket_name: "artifacts-plugins" };
let project = "";
let origin = "";
let runtime: RunningNative | undefined;

beforeAll(async () => {
  if (!enabled) return;
  if (!existsSync(join(root, "dist/worker-app/worker.js"))) throw new Error("missing dist/worker-app/worker.js; run bun run build:cloudflare");
  const source = await readFile(join(root, "e2e/runtime-plugin-fixture.ts"), "utf8");
  project = await mkdtemp(join(tmpdir(), "artifact-native-plugins-"));
  await cp(join(root, "dist/worker-app"), join(project, "dist/worker-app"), { recursive: true });
  await cp(join(root, "dist/cloudflare/assets"), join(project, "dist/cloudflare/assets"), { recursive: true });
  const configPath = join(project, "wrangler.jsonc");
  const config = await prepareCelldConfig(join(root, "wrangler.jsonc"), configPath);
  config.r2_buckets = [...(config.r2_buckets as unknown[] ?? []), plugins];
  config.vars = { ...(config.vars as Record<string, unknown>), PLUGIN_WAREHOUSE_TOKEN: "warehouse-test-token", HOST_ONLY_SECRET: "host-only-value" };
  const port = reservePort();
  origin = `http://127.0.0.1:${port}`;
  // Publish through the binding into the project's persistent local storage,
  // as the auth runtime bootstraps D1, then serve Artifacts from that storage.
  await writeFile(join(project, "seed.js"), 'export default { async fetch(request, env) { if (request.method === "PUT") await env.PLUGINS.put(new URL(request.url).searchParams.get("key"), await request.text()); return new Response("ready"); } };\n');
  await writeFile(configPath, JSON.stringify({ name: config.name, main: "seed.js", compatibility_date: config.compatibility_date, r2_buckets: [plugins] }));
  runtime = await startNativeRuntime({ project, port, readyPath: "/" });
  const seeded = await fetch(`${origin}/?key=plugins/test-warehouse.ts`, { method: "PUT", body: source });
  if (!seeded.ok) throw new Error(`Seeding failed: ${seeded.status}\n${runtime.logs()}`);
  await runtime?.stop();
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  runtime = await startNativeRuntime({ project, port });
}, 120_000);

afterAll(async () => {
  await runtime?.stop();
  if (project) await rm(project, { recursive: true, force: true });
});

nativeTest(`a published plugin source compiles and runs in its own isolate on ${nativeRuntime}`, async () => {
  const client = new Client({ name: `runtime-plugin-${nativeRuntime}`, version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp?workspace=test`)));
    const listed = await client.callTool({ name: "plugins_list", arguments: {} });
    expect((listed.structuredContent as { plugins: { name: string }[] }).plugins.map(plugin => plugin.name)).toContain("test-warehouse");
    const called = await client.callTool({ name: "artifact_plugin_call", arguments: { plugin: "test-warehouse", operation: "query", input: { sql: "select 1" } } });
    expect(called.isError, JSON.stringify(called.content) + runtime?.logs()).not.toBe(true);
    const result = (called.structuredContent as { result: Record<string, unknown> }).result;
    expect(result).toMatchObject({ sql: "select 1", user: { subject: "local", authority: "local" }, secrets: { PLUGIN_WAREHOUSE_TOKEN: "warehouse-test-token" } });
    expect(result.processEnv).not.toContain("HOST_ONLY_SECRET");
    const invalid = await client.callTool({ name: "artifact_plugin_call", arguments: { plugin: "test-warehouse", operation: "query", input: {} } });
    expect(invalid.structuredContent).toMatchObject({ error: "Invalid plugin input", status: 400 });
  } finally { await client.close(); }
}, 60_000);
