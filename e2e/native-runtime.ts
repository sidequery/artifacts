import { join, resolve } from "node:path";
import { ensureCelldRuntime } from "../src/local/celld-runtime";
import { writeWorkerdConfig } from "../src/local/workerd-config";
import { ensureWorkerdRuntime } from "../src/local/workerd-runtime";

const root = resolve(import.meta.dir, "..");
export const nativeRuntime = process.env.WORKERD_INTEGRATION === "1" ? "workerd" : "celld";
const cache = join(root, ".artifacts/test-runtimes");
let executable: Promise<string> | undefined;

async function runtimeBinary() {
  if (nativeRuntime === "workerd") {
    return process.env.WORKERD_BIN ? resolve(process.env.WORKERD_BIN) : ensureWorkerdRuntime({ dataRoot: cache });
  }
  const binary = process.env.CELLD_BIN ?? Bun.which("celld");
  return binary ? resolve(binary) : ensureCelldRuntime({ dataRoot: cache });
}

export function reservePort() {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

export type RunningNative = {
  logs: () => string;
  stop: () => Promise<void>;
};

export async function startNativeRuntime(options: {
  project: string;
  port: number;
  readyPath?: string;
  esbuild?: string;
  allowLoopbackForTests?: boolean;
}): Promise<RunningNative> {
  const { project, port, readyPath = "/health" } = options;
  const binary = await (executable ??= runtimeBinary());
  const env = { ...process.env };
  let command: string[];
  if (nativeRuntime === "workerd") {
    const config = Bun.JSONC.parse(await Bun.file(join(project, "wrangler.jsonc")).text()) as Record<string, unknown>;
    const path = await writeWorkerdConfig({
      project, port, config, dataDir: join(project, ".workerd"),
      allowLoopbackForTests: options.allowLoopbackForTests,
    });
    command = [binary, "serve", "--experimental", path];
    // The archived bundle test places a guarded esbuild first on PATH.
    if (options.esbuild) env.PATH = `${project}:${env.PATH ?? ""}`;
  } else {
    env.CELLD_ESBUILD = options.esbuild ?? process.env.CELLD_ESBUILD ?? join(root, "node_modules/.bin/esbuild");
    command = [binary, "dev", project, "--host", "127.0.0.1", "--port", String(port), "--no-watch", "--logs"];
  }

  const child = Bun.spawn(command, { cwd: project, env, stdout: "pipe", stderr: "pipe" });
  let output = "";
  async function capture(stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    for await (const chunk of stream) output = (output + decoder.decode(chunk, { stream: true })).slice(-64 * 1024);
    output += decoder.decode();
  }
  const drained = Promise.all([capture(child.stdout), capture(child.stderr)]);
  async function stop() {
    if (child.exitCode === null && !child.signalCode) {
      child.kill(nativeRuntime === "workerd" ? "SIGTERM" : "SIGINT");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try { await child.exited; } finally { clearTimeout(timeout); }
    }
    await drained;
  }

  const deadline = Date.now() + 45_000;
  let lastResponse = "no HTTP response";
  try {
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode) {
        await drained;
        throw new Error(`${nativeRuntime} exited before readiness:\n${output}`);
      }
      try {
        const response = await fetch(`http://127.0.0.1:${port}${readyPath}`, { redirect: "manual", signal: AbortSignal.timeout(1000) });
        if (response.ok) {
          await response.body?.cancel();
          return { logs: () => output, stop };
        }
        lastResponse = `HTTP ${response.status}: ${(await response.text()).slice(0, 2000)}`;
      } catch (error) { lastResponse = String(error); }
      await Bun.sleep(100);
    }
    throw new Error(`${nativeRuntime} did not become ready (${lastResponse}):\n${output}`);
  } catch (error) {
    await stop();
    throw error;
  }
}
