import { Database } from "bun:sqlite";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { artifactDataRoot, ensureCelldRuntime } from "./celld-runtime";
import { checkWorkerdState, hostConfig, hostPaths, lockHost, selectRuntime, type HostSettings } from "./host-state";
import { ensureWorkerdRuntime } from "./workerd-runtime";
import { writeWorkerdConfig } from "./workerd-config";

// celld 0.6.1 opens a new SQLite connection for each object-store operation.
// Keep one idle connection so the last close doesn't checkpoint and recreate
// the WAL on every heartbeat. Never hold a transaction across operations.
export function keepObjectStoreOpen(project: string, path = join(project, ".celld", "dev", "objects.sqlite3")): Database | undefined {
  let store: Database | undefined;
  try {
    store = new Database(path, { readwrite: true, create: false });
    // Opening the file alone doesn't attach to the WAL. Finish a read so
    // writers can still checkpoint normally, including on shutdown.
    store.exec("pragma busy_timeout = 1000; pragma synchronous = full; pragma schema_version;");
    return store;
  } catch (error) {
    store?.close();
    console.warn("Could not keep the celld object store open. Continuing with per-operation connections.", error);
    return undefined;
  }
}

type ServerOptions = HostSettings & {
  port?: number;
  signal: AbortSignal;
  onReady?: (url: string) => void | Promise<void>;
};

export async function runArtifactServer(options: ServerOptions): Promise<void> {
  const port = options.port ?? 4786;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("server --port must be an integer between 1 and 65535");
  const paths = hostPaths(options.stateDir);
  const { project, container } = paths;
  const host = container ? "0.0.0.0" : "127.0.0.1";
  await mkdir(project, { recursive: true, mode: 0o700 });
  const release = lockHost(project);
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let store: Database | undefined;
  let stopping: Promise<void> | undefined;
  let runtime: "celld" | "workerd" = "workerd";
  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    if (!child || child.exitCode !== null || child.signalCode) return Promise.resolve();
    const running = child;
    stopping = (async () => {
      running.kill(runtime === "celld" ? "SIGINT" : "SIGTERM");
      const timeout = setTimeout(() => { if (running.exitCode === null && !running.signalCode) running.kill("SIGKILL"); }, 45_000);
      try { await running.exited; } finally { clearTimeout(timeout); }
    })();
    return stopping;
  };
  const abort = () => { void stop(); };
  options.signal.addEventListener("abort", abort);
  try {
    options.signal.throwIfAborted();
    runtime = await selectRuntime(paths);
    const probe = Bun.listen({ hostname: host, port, socket: { data() {} } });
    probe.stop(true);
    const install = { dataRoot: artifactDataRoot(), signal: options.signal, notify: (message: string) => console.error(message) };
    let command: string[];
    let cwd = project;
    const env = { ...process.env };
    if (runtime === "celld") {
      if (options.clusterAddr) throw new Error("Cannot join a workerd cluster with local celld state");
      // Reuse the existing deployment exactly, including any custom worker and
      // assets. Never overwrite the source's config or bundles during migration.
      const file = options.config ?? (container ? "/app/wrangler.jsonc" : join(project, "wrangler.jsonc"));
      const legacy = await hostConfig(paths, file);
      cwd = dirname(legacy.file);
      if (cwd !== dirname(paths.legacy)) throw new Error("Legacy Wrangler config must be beside the .celld directory");
      console.error("Existing celld state detected. Stop the host and run 'artifacts host migrate' to switch to workerd.");
      const executable = await ensureCelldRuntime(install);
      env.CELLD_ESBUILD = process.env.ARTIFACTS_BUNDLED_ESBUILD ??
        createRequire(createRequire(import.meta.url).resolve("esbuild/package.json")).resolve(`@esbuild/${process.platform}-${process.arch}/bin/esbuild`);
      env.CELLD_LTX_RETENTION_SECS ??= "3600";
      env.RUST_LOG ??= "warn";
      command = [executable, "dev", legacy.file, "--host", host, "--port", String(port), "--no-watch", "--logs"];
    } else {
      const { config } = await hostConfig(paths, options.config);
      const mark = await checkWorkerdState(paths, config, options);
      const executable = await ensureWorkerdRuntime(install);
      const path = await writeWorkerdConfig({ project, config, dataDir: paths.data, port, host, cluster: !!options.clusterAddr });
      await mark?.();
      command = [executable, "serve", "--experimental", path];
      if (options.clusterAddr) command.push("--cluster-addr", options.clusterAddr);
    }
    options.signal.throwIfAborted();
    // Reserve stdout for the CLI readiness JSON, including after rollback.
    child = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: process.stderr.fd, stderr: "inherit" });
    const origin = `http://127.0.0.1:${port}`;
    let ready = false;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      options.signal.throwIfAborted();
      if (child.exitCode !== null || child.signalCode) throw new Error(`${runtime} exited during startup (${child.exitCode ?? child.signalCode})`);
      try {
        const response = await fetch(`${origin}/health`, { redirect: "manual", signal: AbortSignal.timeout(500) });
        await response.body?.cancel();
        if (response.ok) { ready = true; break; }
      } catch {}
      await Bun.sleep(100);
    }
    if (!ready) throw new Error(`${runtime} did not become ready within 45 seconds`);
    options.signal.throwIfAborted();
    if (runtime === "celld") store = keepObjectStoreOpen(project, paths.store);
    await options.onReady?.(origin);
    const code = await child.exited;
    if (code !== 0 && !options.signal.aborted) throw new Error(`${runtime} exited (${code})`);
  } finally {
    options.signal.removeEventListener("abort", abort);
    try { await stop(); } finally {
      try { store?.close(); } finally { release(); }
    }
  }
}
