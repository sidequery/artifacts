import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function artifactDataRoot(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform, home = homedir()): string {
  if (env.ARTIFACTS_DATA_HOME || env.CANVAS_DATA_HOME) return resolve(env.ARTIFACTS_DATA_HOME || env.CANVAS_DATA_HOME!);
  const base = platform === "darwin" ? join(home, "Library", "Application Support") : env.XDG_DATA_HOME || join(home, ".local", "share");
  const current = join(base, "sidequery-artifacts"), legacy = join(base, "sidequery-canvas");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}
