import { mkdir } from "node:fs/promises";
import { artifactDataRoot } from "./data-root";
import { checkWorkerdState, hostConfig, hostPaths, lockHost, requireWorkerdState, type HostSettings } from "./host-state";
import { ensureWorkerdRuntime } from "./workerd-runtime";
import { writeWorkerdConfig } from "./workerd-config";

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
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    if (!child || child.exitCode !== null || child.signalCode) return Promise.resolve();
    const running = child;
    stopping = (async () => {
      running.kill("SIGTERM");
      const timeout = setTimeout(() => { if (running.exitCode === null && !running.signalCode) running.kill("SIGKILL"); }, 45_000);
      try { await running.exited; } finally { clearTimeout(timeout); }
    })();
    return stopping;
  };
  const abort = () => { void stop(); };
  options.signal.addEventListener("abort", abort);
  try {
    options.signal.throwIfAborted();
    await requireWorkerdState(paths);
    const probe = Bun.listen({ hostname: host, port, socket: { data() {} } });
    probe.stop(true);
    const install = { dataRoot: artifactDataRoot(), signal: options.signal, notify: (message: string) => console.error(message) };
    const { config } = await hostConfig(paths, options.config);
    const mark = await checkWorkerdState(paths, config, options);
    const executable = await ensureWorkerdRuntime(install);
    const path = await writeWorkerdConfig({ project, config, dataDir: paths.data, port, host, cluster: !!options.clusterAddr });
    await mark?.();
    const command = [executable, "serve", "--experimental", path];
    if (options.clusterAddr) command.push("--cluster-addr", options.clusterAddr);
    options.signal.throwIfAborted();
    // Reserve stdout for the CLI readiness JSON.
    child = Bun.spawn(command, { cwd: project, stdin: "ignore", stdout: process.stderr.fd, stderr: "inherit" });
    const origin = `http://127.0.0.1:${port}`;
    let ready = false;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      options.signal.throwIfAborted();
      if (child.exitCode !== null || child.signalCode) throw new Error(`workerd exited during startup (${child.exitCode ?? child.signalCode})`);
      try {
        const response = await fetch(`${origin}/health`, { redirect: "manual", signal: AbortSignal.timeout(500) });
        await response.body?.cancel();
        if (response.ok) { ready = true; break; }
      } catch {}
      await Bun.sleep(100);
    }
    if (!ready) throw new Error(`workerd did not become ready within 45 seconds`);
    options.signal.throwIfAborted();
    await options.onReady?.(origin);
    const code = await child.exited;
    if (code !== 0 && !options.signal.aborted) throw new Error(`workerd exited (${code})`);
  } finally {
    options.signal.removeEventListener("abort", abort);
    try { await stop(); } finally { release(); }
  }
}
