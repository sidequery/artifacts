import { ensureManagedRuntime, type RuntimeArtifact, type RuntimeOptions } from "./managed-runtime";

export const WORKERD_VERSION = "1.20261225.1";

// GitHub release v1.20261225.1 asset digests and the SHA-256 of each
// decompressed executable, verified from those exact archives.
const artifacts: Record<string, RuntimeArtifact> = {
  "darwin-arm64": {
    target: "darwin-arm64",
    archiveSha256: "4581f334f7c1dda9056fc54d9199574a80d0bb5e78f87912539694066323ceb3",
    binarySha256: "ef68921c9bd54ee48895707eacda966e142c617dd6c36d44b80f6994eb9527f7",
  },
  "linux-arm64": {
    target: "linux-arm64",
    archiveSha256: "4f3792fd0c8d2f32605556b1a99475b3704b0dbdf5c88d83dc92f8b6d2c45eab",
    binarySha256: "4a6cc9a72caa59a7a7b2e23ea5c72b4f291e96643b38c7d1416dea0144ff9dbc",
  },
  "linux-x64": {
    target: "linux-64",
    archiveSha256: "2cec0b021d1fb9735e804b10c3e84a88d027c58c1670ca3864f5c63aee223b93",
    binarySha256: "49d381637f06417abdbc7548d5cac4cb781b6f32535458cdde0a7cd791387bda",
  },
};

export function workerdArtifact(platform: string = process.platform, arch: string = process.arch): RuntimeArtifact {
  const artifact = artifacts[`${platform}-${arch}`];
  if (!artifact) throw new Error(`Managed workerd ${WORKERD_VERSION} does not support ${platform}/${arch}. Available: macOS arm64 and Linux glibc arm64/x64.`);
  return artifact;
}

export async function ensureWorkerdRuntime(options: RuntimeOptions): Promise<string> {
  return ensureManagedRuntime(options, {
    name: "workerd",
    repository: "cloudflare/workerd",
    version: WORKERD_VERSION,
    artifact: options.artifact ?? workerdArtifact(),
    bundled: process.env.ARTIFACTS_BUNDLED_WORKERD,
    maxOutputLength: 256 * 1024 * 1024,
  });
}
