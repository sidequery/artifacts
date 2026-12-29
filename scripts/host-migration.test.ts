import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { prepareCelldConfig } from "./prepare-celld";
import { reservePort } from "../e2e/native-runtime";
import { ensureCelldRuntime } from "../src/local/celld-runtime";
import { ensureWorkerdRuntime } from "../src/local/workerd-runtime";
import { hostPaths, selectRuntime, storeHash } from "../src/local/host-state";

const root = resolve(import.meta.dir, "..");

test.skipIf(process.env.WORKERD_INTEGRATION !== "1")("the CLI migrates real celld data, restarts workerd, and rolls back without overwriting either store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "artifacts-cutover-"));
  const project = join(dir, "server"), paths = hostPaths(project);
  const port = reservePort();
  const origin = "http://127.0.0.1:" + port;
  const cache = join(root, ".artifacts/test-runtimes");
  const env = {
    ...process.env, TMPDIR: dir, HOME: dir, ARTIFACTS_DATA_HOME: dir,
    ARTIFACTS_BUNDLED_CELLD: process.env.CELLD_BIN ?? await ensureCelldRuntime({dataRoot:cache}),
    ARTIFACTS_BUNDLED_WORKERD: process.env.WORKERD_BIN ?? await ensureWorkerdRuntime({dataRoot:cache}),
  };
  const cli = (...args: string[]) => [process.execPath, join(root, "src/cli.ts"), "host", ...args];
  const action = async (ok: boolean, ...args: string[]) => {
    const result = Bun.spawn(cli(...args), { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(result.stdout).text(), new Response(result.stderr).text(), result.exited]);
    expect(code, err).toBe(ok ? 0 : 1);
    return ok ? JSON.parse(out) : err;
  };
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const stop = async () => {
    if (!child) return;
    if (child.exitCode === null) child.kill("SIGINT");
    const timer = setTimeout(() => child?.kill("SIGKILL"), 55000);
    try { expect(await child.exited).toBe(0); } finally { clearTimeout(timer); child = undefined; }
  };
  async function serve(run: (client: Client) => Promise<void>, legacy = false) {
    const command = legacy ? [env.ARTIFACTS_BUNDLED_CELLD, "dev", project, "--port", String(port), "--host", "127.0.0.1", "--no-watch"] : cli("--port", String(port));
    const server = Bun.spawn(command, { cwd: project, env: { ...env, CELLD_ESBUILD: join(root, "node_modules/.bin/esbuild") },
      stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    child = server;
    const output = new Response(server.stdout).text();
    const client = new Client({ name: "migration-check", version: "1" });
    try {
      const deadline = Date.now() + 45000;
      while (child.exitCode === null && Date.now() < deadline) {
        try { if ((await fetch(origin + "/health", {signal:AbortSignal.timeout(1000)})).ok) break; } catch {}
        await Bun.sleep(100);
      }
      await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp")));
      await run(client);
    } finally { await client.close(); await stop(); }
    if (!legacy) expect(JSON.parse(await output)).toMatchObject({ ok: true, port, url: origin });
  }
  async function tool(c: Client, name: string, args: Record<string, unknown>) {
    const result = await c.callTool({name, arguments:{name:"portable", ...args}});
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return result.structuredContent as Record<string, any>;
  }
  async function counter(c: Client, method: string) {
    const {response} = await tool(c, "artifact_request", {request:{method,path:"/",headers:[]}});
    expect(response.status).toBe(200);
    return JSON.parse(Buffer.from(response.body, "base64").toString());
  }
  const file = new Uint8Array([0, 255, 17]);
  let uploaded: any;
  try {
    await mkdir(project);
    expect(await selectRuntime(paths)).toBe("workerd");
    await cp(join(root,"dist/worker-app"),join(project,"dist/worker-app"),{recursive:true,filter:path => !path.endsWith(".map")});
    await cp(join(root,"dist/cloudflare/assets"),join(project,"dist/cloudflare/assets"),{recursive:true});
    await prepareCelldConfig(join(root,"wrangler.jsonc"),join(project,"wrangler.jsonc"));
    await serve(async c => {
      await tool(c, "artifact_write", {
        contents:'import {H1} from "sidequery/artifacts"; export default function App(){return <H1>Portable</H1>}',
        server:`import { DurableObject } from "cloudflare:workers";
          export class ArtifactServer extends DurableObject {
            async fetch(r:Request){
              const s=this.ctx.storage;
              s.sql.exec("create table if not exists tab (n integer)");
              if(r.method==="POST"){
                s.sql.exec("insert into tab values(1)");
                await s.put("flag","retained");
              }
              return Response.json([s.sql.exec("select count(*) as n from tab").one().n,await s.get("flag")]);
            }
          }`,
      });
      expect(await counter(c, "POST")).toEqual([1,"retained"]);
      const {result} = await tool(c, "artifact_files", {request:{operation:"upload",name:"sample.bin",type:"application/octet-stream",size:file.length}});
      expect((await fetch(result.url,{method:"PUT",body:file})).status).toBe(201);
      uploaded = (await tool(c, "artifact_files", {request:{operation:"list"}})).result.files[0];
    }, true);
    expect(await selectRuntime(paths)).toBe("celld");
    const original = await storeHash(paths.store);
    expect(await action(true,"migrate","--check")).toMatchObject({migrated:false,counts:{facets:1,blobs:1}});
    expect(existsSync(paths.data)).toBe(false);
    expect(await action(true,"migrate")).toMatchObject({migrated:true,counts:{facets:1,blobs:1}});
    expect(await selectRuntime(paths)).toBe("workerd");
    expect(await action(false,"migrate")).toContain("already exists");
    await serve(async c => {
      expect(await action(false,"rollback")).toContain("Cannot lock");
      expect(await counter(c, "GET")).toEqual([1,"retained"]);
      expect(await counter(c, "POST")).toEqual([2,"retained"]);
      const {result} = await tool(c,"artifact_files",{request:{operation:"list"}});
      expect(result.files).toEqual([uploaded]);
      const download = await tool(c,"artifact_files",{request:{operation:"download",id:uploaded.id}});
      expect(new Uint8Array(await (await fetch(download.result.url)).arrayBuffer())).toEqual(file);
    });
    await serve(async c => { expect(await counter(c,"GET")).toEqual([2,"retained"]); });
    expect(await storeHash(paths.store)).toBe(original);
    await rename(paths.data,paths.data+".missing");
    await expect(selectRuntime(paths)).rejects.toThrow("partially restored");
    await rename(paths.data+".missing",paths.data);
    const backup = await readFile(paths.store);
    await writeFile(paths.store,Buffer.alloc(backup.length));
    expect(await action(false,"rollback")).toContain("changed");
    await writeFile(paths.store,backup);
    const reverted = await action(true,"rollback");
    expect(existsSync(join(reverted.retained,"artifacts-migration.json"))).toBe(true);
    expect(await selectRuntime(paths)).toBe("celld");
    await serve(async c => { expect(await counter(c,"GET")).toEqual([1,"retained"]); });
  } finally { await stop(); await rm(dir,{recursive:true,force:true}); }
}, 180000);
