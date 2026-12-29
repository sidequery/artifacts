import { join, resolve } from "node:path";
import { writeWorkerdConfig } from "../src/local/workerd-config";
import { ensureWorkerdRuntime } from "../src/local/workerd-runtime";

const root = resolve(import.meta.dir, "..");
export const workerdIntegration = process.env.WORKERD_INTEGRATION === "1";
const cache = join(root, ".artifacts/test-runtimes");
let executable: Promise<string> | undefined;

async function runtimeBinary() {
  return process.env.WORKERD_BIN ? resolve(process.env.WORKERD_BIN) : ensureWorkerdRuntime({ dataRoot: cache });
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
  const config = Bun.JSONC.parse(await Bun.file(join(project, "wrangler.jsonc")).text()) as Record<string, unknown>;
  const path = await writeWorkerdConfig({
    project, port, config, dataDir: join(project, ".workerd"),
    allowLoopbackForTests: options.allowLoopbackForTests,
  });
  const command = [binary, "serve", "--experimental", path];
  // The archived bundle test places a guarded esbuild first on PATH.
  if (options.esbuild) env.PATH = `${project}:${env.PATH ?? ""}`;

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
      child.kill("SIGTERM");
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
        throw new Error(`workerd exited before readiness:\n${output}`);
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
    throw new Error(`workerd did not become ready (${lastResponse}):\n${output}`);
  } catch (error) {
    await stop();
    throw error;
  }
}
