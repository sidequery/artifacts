import { readyUrl } from "./cli-readiness";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const binary = resolve(process.env.ARTIFACTS_EXECUTABLE ?? join(import.meta.dir, `../dist/binaries/artifacts-${process.platform}-${process.arch}`));
test("one executable runs CLI, compiler and MCP without Bun or a source checkout", async () => {
  const directory = await mkdtemp(join(tmpdir(), "canvas-executable-test-"));
  const env = { PATH: "/usr/bin:/bin", HOME: join(directory,"home"), ARTIFACTS_DATA_HOME: join(directory,"data"), HERDR_CANVAS_HISTORY_DB: join(directory,"history.sqlite") };
  const run = async (args: string[]) => {
    const child = Bun.spawn([binary,...args],{cwd:directory,env,stdin:"ignore",stdout:"pipe",stderr:"pipe"});
    const [out,err,code] = await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
    if(code!==0) throw new Error(`${args[0]} failed: ${err}\n${out}`);
    return out;
  };
  let client: Client | undefined;
  try {
    expect(await run(["version"])).toContain("@sidequery/artifacts");
    const help = await run(["help"]);
    expect(help).toContain("artifacts host install");
    expect(help).not.toContain("tailscale");
    const source = join(directory,"hello.canvas.tsx");
    await Bun.write(source, 'import {H1} from "sidequery/artifacts"; export default function Hello(){return <H1>Standalone Canvas</H1>}');
    expect(JSON.parse(await run(["write","hello","--file",source,"--dir",join(directory,"canvases")])).ok).toBe(true);
    expect(JSON.parse(await run(["compile","hello","--dir",join(directory,"canvases")])).bytes).toBeGreaterThan(1000);
    client = new Client({name:"standalone-test",version:"1"});
    await client.connect(new StdioClientTransport({command:binary,args:["mcp","--dir",join(directory,"canvases")],env,stderr:"pipe"}));
    expect((await client.listTools()).tools.some(tool=>tool.name==="artifact_write")).toBe(true);
    expect((await client.callTool({name:"artifact_guide",arguments:{}})).isError).not.toBe(true);
    const packages = await readdir(join(directory,"data/packages"));
    expect(packages).toHaveLength(1);
    const packaged = join(directory,"data/packages",packages[0]!,"package");
    expect(existsSync(join(packaged,"deployments"))).toBe(false);
    expect(existsSync(join(packaged,"dist/runner-status"))).toBe(false);
    const native = join(packaged,"native");
    expect(await readdir(native)).toEqual(["workerd"]);
    // Exercise the embedded runtime with no interactive tools on PATH.
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    const host = Bun.spawn([binary, "host", "--port", String(port)], {
      env, cwd: directory, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const stderr = new Response(host.stderr).text();
    const [startup, output] = host.stdout.tee();
    const stdout = new Response(output).text();
    try {
      const origin = await readyUrl(startup, 45_000);
      expect(origin).toBe(`http://127.0.0.1:${port}`);
      const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      expect(response.ok).toBe(true);
    } finally {
      if (host.exitCode === null) host.kill("SIGTERM");
      expect(await host.exited, await stderr).toBe(0);
    }
    expect(JSON.parse(await stdout)).toMatchObject({ ok: true, port });
    // The embedded runtime runs without downloading another binary.
    expect(existsSync(join(directory,"data/runtimes/workerd"))).toBe(false);
  } finally {await client?.close();await rm(directory,{recursive:true,force:true});}
},180000);
