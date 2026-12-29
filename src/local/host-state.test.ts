import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertCompatibleStorage, celldId, checkWorkerdState, hostConfig, hostPaths, resolveCelldNames,
  requireWorkerdState, storageIdentity, validateClusterSource,
} from "./host-state";
import type { CelldCell } from "./celld-reader";

const config = {
  name: "canvas", main: "worker.js", vars: { ENVIRONMENT: "production", ACCESS_TEAM_DOMAIN: "example" },
  durable_objects: { bindings: [{ name: "LIBRARIES", class_name: "CanvasLibrary" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["CanvasLibrary"] }],
  r2_buckets: [{binding:"FILES",bucket_name:"uploads"},{binding:"PLUGINS",bucket_name:"plugins"}],
};
const identity = storageIdentity(config);

test("host storage guards bind each resource to its role and preserve the private library identity", () => {
  const swap = {...config,r2_buckets:[{binding:"FILES",bucket_name:"plugins"},{binding:"PLUGINS",bucket_name:"uploads"}]};
  for (const next of [swap, {...config, vars:{...config.vars,ACCESS_TEAM_DOMAIN:"another"}}, {...config,name:"another"}]) {
    expect(() => assertCompatibleStorage(identity, storageIdentity(next))).toThrow("identity");
  }
  const renamed = {...config, migrations:[...config.migrations,{tag:"v2",renamed_classes:[{from:"CanvasLibrary",to:"Library"}]}],
    durable_objects:{bindings:[{name:"LIBRARIES",class_name:"Library"}]}};
  assertCompatibleStorage(identity, storageIdentity(renamed));
});

test("legacy actor names must match their original namespace and D1 handles database_name without database_id", () => {
  const id = celldId("cells:v1:6:canvas:CanvasLibrary","custom");
  const cell: CelldCell = {className:"CanvasLibrary",id,sqlitePath:"unused",facets:[]};
  expect(() => resolveCelldNames([{...cell}],config)).toThrow("--names");
  expect(() => resolveCelldNames([{...cell}],config,{["CanvasLibrary:"+id]:"wrong"})).toThrow("does not match");
  resolveCelldNames([cell],config,{["CanvasLibrary:"+id]:"custom"});
  expect(cell.name).toBe("custom");
  const d1: CelldCell = {className:"__D1Database",id:celldId("cells:v1:d1:__D1Database","accounts"),sqlitePath:"unused",facets:[]};
  resolveCelldNames([d1],{d1_databases:[{binding:"AUTH_DB",database_name:"accounts"}]});
  expect(d1.name).toBe("AUTH_DB");
});

test("a cluster cannot start from a partially published, native, or legacy bucket", async () => {
  const good = {version:1, state:"verified", fleet:false, worker:"canvas", apps:0, identity, source:"c".repeat(64),
    results:[{cells:1, facets:1, kv:0, blobs:1, rows:2, alarms:0}]};
  const store = (item?: unknown, prefix?: string) => ({
    async json<T>() { return item ? {value:item as T,etag:"test"} : undefined; },
    async hasPrefix(name: string) { return prefix === name; },
  });
  await validateClusterSource(store(good),identity);
  await validateClusterSource(store(),identity);
  for (const change of [{state:"importing"},{fleet:true},{worker:"other"},{results:[]}]) {
    await expect(validateClusterSource(store({...good,...change}),identity)).rejects.toThrow("migration");
  }
  for (const prefix of ["cells/","deploy/","artifacts-workerd/"]) {
    await expect(validateClusterSource(store(undefined,prefix),identity)).rejects.toThrow("separate");
  }
});

test("state selection refuses missing databases and conflicting unverified data, and reads celld variable overrides", async () => {
  const project = await mkdtemp(join(tmpdir(),"host-state-"));
  try {
    const paths = hostPaths(project);
    const file = join(project,"wrangler.jsonc");
    await writeFile(file,JSON.stringify(config));
    await writeFile(join(project,".dev.vars"), "# ignored\nACCESS_TEAM_DOMAIN='example'\nVALUE=\"value=ok\"\n");
    expect((await hostConfig(paths,file)).config.vars.VALUE).toBe("value=ok");
    await mkdir(join(paths.legacy,"dev"),{recursive:true});
    await expect(requireWorkerdState(paths)).rejects.toThrow("Incomplete");
    await writeFile(paths.store,"fixture");
    await expect(requireWorkerdState(paths)).rejects.toThrow("artifacts host migrate");
    await mkdir(paths.data);
    await expect(requireWorkerdState(paths)).rejects.toThrow("Both");
    await writeFile(paths.receipt,JSON.stringify({version:1,id:"test",digest:"a".repeat(64),source:"old",identity,databases:["lost.sqlite"]}));
    await expect(checkWorkerdState(paths,config,{})).rejects.toThrow("missing");
  } finally { await rm(project,{recursive:true,force:true}); }
});
