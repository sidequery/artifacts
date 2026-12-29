import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { ensureWorkerdRuntime, workerdArtifact, WORKERD_VERSION } from "./workerd-runtime";

test("selects the correct release asset for every supported target", () => {
  expect(workerdArtifact("darwin", "arm64").target).toBe("darwin-arm64");
  expect(workerdArtifact("linux", "arm64").target).toBe("linux-arm64");
  expect(workerdArtifact("linux", "x64").target).toBe("linux-64");
  expect(() => workerdArtifact("linux", "riscv64")).toThrow("does not support");
});

test("workerd checks both digests and reuses only a verified executable", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "artifact-workerd-test-"));
  try {
    const binary = Buffer.from("fixture");
    const compressed = gzipSync(binary);
    const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const artifact = { target: "fixture", archiveSha256: sha256(compressed), binarySha256: sha256(binary) };
    const fetch = async (url: string) => {
      expect(url).toBe(`https://github.com/cloudflare/workerd/releases/download/v${WORKERD_VERSION}/workerd-fixture.gz`);
      return new Response(compressed);
    };
    const options = { dataRoot, artifact, fetch };
    await expect(ensureWorkerdRuntime({ ...options, fetch: async () => new Response("bad") })).rejects.toThrow("archive checksum");
    await expect(ensureWorkerdRuntime({ ...options, artifact: { ...artifact, binarySha256: "wrong" } })).rejects.toThrow("executable checksum");
    const executable = await ensureWorkerdRuntime(options);
    expect(executable).toBe(join(dataRoot, "runtimes", "workerd", WORKERD_VERSION, "fixture", "workerd"));
    expect(await readFile(executable)).toEqual(binary);
    await chmod(executable, 0o600);
    const offline = { ...options, fetch: async () => { throw new Error("offline"); } };
    expect(await ensureWorkerdRuntime(offline)).toBe(executable);
    expect((await stat(executable)).mode & 0o777).toBe(0o700);
    await writeFile(executable, "broken");
    await expect(ensureWorkerdRuntime(offline)).rejects.toThrow("Cached workerd checksum");
  } finally { await rm(dataRoot, { recursive: true, force: true }); }
});
