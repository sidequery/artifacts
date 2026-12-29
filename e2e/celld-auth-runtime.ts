import { existsSync } from "node:fs";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { prepareCelldConfig } from "../scripts/prepare-celld";
import { nativeRuntime, startNativeRuntime, type RunningNative } from "./native-runtime";

const root = resolve(import.meta.dir, "..");
const appDirectory = resolve(root, "dist/worker-app");
const assetsDirectory = resolve(root, "dist/cloudflare/assets");
const migrationsDirectory = resolve(root, "cloudflare/migrations");
type RuntimeOptions = {
  port: number;
  bindings: Record<string, string>;
};

function migrationNumber(name: string): bigint {
  const prefix = name.match(/^\d+/)?.[0];
  if (!prefix) throw new Error(`D1 migration ${JSON.stringify(name)} has no numeric prefix`);
  return BigInt(prefix);
}

async function readMigrations() {
  const entries = (await readdir(migrationsDirectory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith(".sql"))
    .sort((left, right) => {
      const byNumber = migrationNumber(left.name) < migrationNumber(right.name)
        ? -1
        : migrationNumber(left.name) > migrationNumber(right.name) ? 1 : 0;
      return byNumber || left.name.localeCompare(right.name);
    });
  return Promise.all(entries.map(async entry => ({
    name: entry.name,
    sql: (await readFile(join(migrationsDirectory, entry.name), "utf8")).replace(/^--.*$/gm, "").trim(),
  })));
}

async function writeMigrationWorker(project: string) {
  const migrations = await readMigrations();
  const source = `
const migrations = ${JSON.stringify(migrations)};
const quote = value => "'" + value.replaceAll("'", "''") + "'";

export default {
  async fetch(request, env) {
    if (request.method === "GET") return new Response("ready");
    if (request.method !== "POST") return new Response("POST only", { status: 405 });
    await env.AUTH_DB.exec('create table if not exists "d1_migrations" (id integer primary key autoincrement, name text unique, applied_at datetime not null default current_timestamp);');
    const applied = [];
    for (const migration of migrations) {
      const existing = await env.AUTH_DB.prepare('select name from "d1_migrations" where name = ?').bind(migration.name).first("name");
      if (existing !== null) continue;
      await env.AUTH_DB.exec(migration.sql + '\\ninsert into "d1_migrations" (name) values (' + quote(migration.name) + ');');
      applied.push(migration.name);
    }
    return Response.json({ applied });
  },
};
`;
  await writeFile(join(project, "migrate.js"), source);
  return migrations.map(migration => migration.name);
}

export async function startNativeAuthRuntime({ port, bindings }: RuntimeOptions): Promise<{ origin: string; logs: () => string; close: () => Promise<void> }> {
  if (!existsSync(join(appDirectory, "worker.js"))) throw new Error("missing dist/worker-app/worker.js; run bun run build:cloudflare");
  if (!existsSync(assetsDirectory)) throw new Error("missing dist/cloudflare/assets; run bun run build:cloudflare");

  const project = await mkdtemp(join(tmpdir(), "artifact-native-auth-"));
  const configPath = join(project, "wrangler.jsonc");
  const origin = `http://127.0.0.1:${port}`;
  let runtime: RunningNative | undefined;
  let closed = false;

  try {
    await cp(appDirectory, join(project, "dist/worker-app"), { recursive: true });
    await cp(assetsDirectory, join(project, "dist/cloudflare/assets"), { recursive: true });
    await cp(migrationsDirectory, join(project, "cloudflare/migrations"), { recursive: true });
    const expectedMigrations = await writeMigrationWorker(project);
    const config = await prepareCelldConfig(resolve(root, "wrangler.jsonc"), configPath);
    config.d1_databases = [{
      binding: "AUTH_DB",
      database_name: "artifact-auth",
      migrations_dir: "cloudflare/migrations",
    }];
    config.vars = { ...(config.vars as Record<string, unknown> | undefined), ...bindings };
    await writeFile(configPath, `${JSON.stringify({
      name: config.name,
      main: "migrate.js",
      compatibility_date: config.compatibility_date,
      compatibility_flags: config.compatibility_flags,
      d1_databases: config.d1_databases,
    }, null, 2)}\n`);

    runtime = await startNativeRuntime({ project, port, readyPath: "/" });
    const migrationResponse = await fetch(origin, { method: "POST" });
    const migrationResult = await migrationResponse.json() as { applied?: unknown };
    if (!migrationResponse.ok || JSON.stringify(migrationResult.applied) !== JSON.stringify(expectedMigrations)) {
      throw new Error(`${nativeRuntime} D1 migration bootstrap failed (${migrationResponse.status}): ${JSON.stringify(migrationResult)}\n${runtime.logs()}`);
    }
    await runtime?.stop();
    runtime = undefined;

    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);

    runtime = await startNativeRuntime({ project, port, allowLoopbackForTests: true });
  } catch (error) {
    await runtime?.stop();
    await rm(project, { recursive: true, force: true });
    throw error;
  }

  return {
    origin,
    logs: () => runtime?.logs() ?? "",
    async close() {
      if (closed) return;
      closed = true;
      await runtime?.stop();
      await rm(project, { recursive: true, force: true });
    },
  };
}
