import { chmod, copyFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ensureWorkerdRuntime } from "../src/local/workerd-runtime";
import { prepareHostConfig } from "./prepare-host";

const root = resolve(import.meta.dir, "..");
const output = join(root, "dist/container");
await mkdir(join(output, "bin"), { recursive: true });
const workerd = await ensureWorkerdRuntime({ dataRoot: join(output, "cache") });
const destination = join(output, "bin", "workerd");
await copyFile(workerd, destination);
await chmod(destination, 0o755);
await prepareHostConfig(join(root, "wrangler.jsonc"), join(output, "wrangler.jsonc"));
