import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../test/fixtures";
import { runArtifactServer } from "./server";
import { hostPaths } from "./host-state";

test("an unmigrated host stops before starting a runtime or altering the legacy store", async () => {
  const stateDir = tempDir();
  const paths = hostPaths(stateDir);
  try {
    mkdirSync(join(paths.legacy, "dev"), { recursive: true });
    writeFileSync(paths.store, "legacy fixture");
    await expect(runArtifactServer({ stateDir, signal: new AbortController().signal })).rejects.toThrow("artifacts host migrate");
    expect(readFileSync(paths.store, "utf8")).toBe("legacy fixture");
    expect(existsSync(paths.data)).toBe(false);
    expect(existsSync(paths.selected)).toBe(false);
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});
