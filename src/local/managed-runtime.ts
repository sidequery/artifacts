import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

export type RuntimeArtifact = { target: string; archiveSha256: string; binarySha256: string };
export type RuntimeOptions = {
  dataRoot: string;
  signal?: AbortSignal;
  notify?: (message: string) => void;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  artifact?: RuntimeArtifact;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function verify(path: string, expected: string, label: string, signal?: AbortSignal) {
  // A workerd executable is about 150 MB. Verify it without buffering another copy.
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  if (hash.digest("hex") !== expected) throw new Error(`${label} checksum mismatch: ${path}`);
}

export async function ensureManagedRuntime(options: RuntimeOptions, runtime: {
  name: "workerd" | "celld";
  repository: string;
  version: string;
  artifact: RuntimeArtifact;
  bundled?: string;
  maxOutputLength: number;
}): Promise<string> {
  const { name, version, artifact } = runtime;
  options.signal?.throwIfAborted();
  if (runtime.bundled && !options.artifact) {
    const embedded = resolve(runtime.bundled);
    await verify(embedded, artifact.binarySha256, `Bundled ${name}`, options.signal);
    // Standalone extraction sets executable permissions. Docker's bundled
    // binaries are owned by root and may live on a read-only filesystem.
    await access(embedded, constants.X_OK);
    return embedded;
  }
  const executable = join(options.dataRoot, "runtimes", name, version, artifact.target, name);
  try {
    await verify(executable, artifact.binarySha256, `Cached ${name}`, options.signal);
    if (((await stat(executable)).mode & 0o777) !== 0o700) await chmod(executable, 0o700);
    return executable;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  options.signal?.throwIfAborted();
  options.notify?.(`Downloading ${name} ${version} for ${artifact.target}…`);
  const url = `https://github.com/${runtime.repository}/releases/download/v${version}/${name}-${artifact.target}.gz`;
  const response = await (options.fetch ?? globalThis.fetch)(url, {
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`${name} download failed: HTTP ${response.status}`);
  const compressed = new Uint8Array(await response.arrayBuffer());
  if (sha256(compressed) !== artifact.archiveSha256) throw new Error(`${name} archive checksum mismatch; nothing was installed`);
  const binary = gunzipSync(compressed, { maxOutputLength: runtime.maxOutputLength });
  if (sha256(binary) !== artifact.binarySha256) throw new Error(`${name} executable checksum mismatch; nothing was installed`);
  options.signal?.throwIfAborted();
  await mkdir(dirname(executable), { recursive: true, mode: 0o700 });
  const temporary = `${executable}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, binary, { mode: 0o700, flag: "wx", signal: options.signal });
    options.signal?.throwIfAborted();
    await rename(temporary, executable);
  } finally {
    await rm(temporary, { force: true });
  }
  return executable;
}
