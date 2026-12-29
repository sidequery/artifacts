import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ensureManagedRuntime, type RuntimeArtifact, type RuntimeOptions } from "./managed-runtime";

export const CELLD_VERSION = "0.6.1";
// Archive digests from the GitHub v0.6.1 release API; executable digests computed
// from those verified archives. Pin both so cached executables are checked too.
const artifacts: Record<string, RuntimeArtifact> = {
  "darwin-arm64": { target: "aarch64-apple-darwin", archiveSha256: "3033cc4f428433f4239ac616a04092cd4b6c7db19f2f5ba9926c86ec56c34c95", binarySha256: "91f6d7a470720c300efddf75e666f121c0f51bbaf7a245d9d76efffaefeecf57" },
  "linux-arm64": { target: "aarch64-unknown-linux-gnu", archiveSha256: "ab99053bcced225bb5b54f428792260c905b782b8a61947362a12ce3a9c22def", binarySha256: "45827115ef4e05527a1d0aa5ac8c64d75fc6a8d1dcde9c837e97f67898aa0e98" },
  "linux-x64": { target: "x86_64-unknown-linux-gnu", archiveSha256: "79a8253cff5d4e8a4a9f7a2611e393390f7fe9025f00e88467875b007c44866b", binarySha256: "810b2a0b70e3420daee80f1d5378de5ba28651f0371ec7aa70b6c5de77e70d9e" },
};

export function celldArtifact(platform: string = process.platform, arch: string = process.arch): RuntimeArtifact {
  const artifact = artifacts[`${platform}-${arch}`];
  if (!artifact) throw new Error(`Managed celld ${CELLD_VERSION} does not support ${platform}/${arch}. Available: macOS arm64 and Linux glibc arm64/x64. Other Artifact commands do not require celld.`);
  return artifact;
}

export function artifactDataRoot(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform, home = homedir()): string {
  if (env.ARTIFACTS_DATA_HOME || env.CANVAS_DATA_HOME) return resolve(env.ARTIFACTS_DATA_HOME || env.CANVAS_DATA_HOME!);
  const base = platform === "darwin" ? join(home, "Library", "Application Support") : env.XDG_DATA_HOME || join(home, ".local", "share");
  const current = join(base, "sidequery-artifacts"), legacy = join(base, "sidequery-canvas");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export async function ensureCelldRuntime(options: RuntimeOptions): Promise<string> {
  return ensureManagedRuntime(options, {
    name: "celld",
    repository: "denoland/celld",
    version: CELLD_VERSION,
    artifact: options.artifact ?? celldArtifact(),
    bundled: process.env.ARTIFACTS_BUNDLED_CELLD,
    maxOutputLength: 128 * 1024 * 1024,
  });
}
