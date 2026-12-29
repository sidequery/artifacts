import { expect, test } from "bun:test";
import { constants, Database } from "bun:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { CreateBucketCommand, ListBucketsCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { launchMaintenance } from "../../src/local/workerd-import";
import { inventory, migrateFleet, migrationStores } from "./migrate-fleet";
import { requireFleetMigrationComplete, workerdBucket } from "./fleet-workerd";
import { readFleetRegistry } from "../../cloudflare/native-worker/fleet-contract";

test("fleet import rejects duplicate identities in the celld source registry", () => {
  const app = "11111111-1111-4111-8111-111111111111";
  const script_name = `art-app-${app.replaceAll("-", "")}`, version = "b".repeat(16);
  const entry = {
    app, revision: "a".repeat(64), crons: [], queues: [],
    pointer: { script_name, version, prefix: `deploy/${script_name}/${version}`, rollout: { percent: 100 } },
  };
  expect(readFleetRegistry({ schema_version: 1, apps: [entry] }).apps).toEqual([entry]);
  expect(() => readFleetRegistry({ schema_version: 1, apps: [entry, entry] })).toThrow("Invalid native fleet app");
});

test("fleet migration rejects overlapping prefixes before connecting to S3", () => {
  const client = new S3Client({ region: "us-east-1" });
  try {
    const old = "s3://fixture/old";
    for (const other of [
      old,
      old + "/",
      old + "/new",
      "s3://fixture",
      "s3://fixture/old/../new",
      "s3://fixture/old%2Fnew",
    ]) {
      expect(() => migrationStores(client, old, other)).toThrow();
    }
    expect(migrationStores(client, old, "s3://fixture/old2").to.prefix).toBe("old2");
  } finally {
    client.destroy();
  }
});

const alarmAt = Date.now() + 86400_000;
const fixture = `
import {DurableObject} from "cloudflare:workers";
export class CanvasLibrary extends DurableObject {
  async fetch() {
    const s=this.ctx.storage;
    s.sql.exec("create table parent(k integer primary key autoincrement, body blob, note text)");
    s.sql.exec("insert into parent values(9007199254740993,x'00ff','001')");
    s.sql.exec("create table child(k integer references parent(k))");
    s.sql.exec("insert into child values(9007199254740993)");
    s.sql.exec("create trigger no_replay after insert on parent begin insert into child values(new.k); end");
    await s.put("fixture",{items:[1,"OK"]});
    await s.setAlarm(${alarmAt});
    return new Response("saved");
  }
  async alarm(){}
}
export default { async fetch(r,env) {
  if (r.method!=="POST") return new Response("ok");
  await env.FILES.put("demo/file","contents",{customMetadata:{name:"demo"},httpMetadata:{contentType:"text/plain"}});
  return env.LIBRARIES.getByName("team").fetch(r);
}};
`;

test.skipIf(process.env.WORKERD_FLEET_MIGRATION !== "1")(
  "a frozen celld store migrates through S3 and an independent workerd cluster instance can recover it",
  async () => {
    const endpoint = process.env.FLEET_TEST_S3_ENDPOINT ?? "http://127.0.0.1:5117";
    if (new URL(endpoint).hostname !== "127.0.0.1") throw new Error("Use a disposable loopback S3 fixture");
    const workerd = process.env.WORKERD_BIN!,
      celld = process.env.CELLD_BIN!;
    if (!workerd || !celld) throw new Error("Set WORKERD_BIN and CELLD_BIN");
    const stage = await mkdtemp(join(tmpdir(), "fixture-fleet-migration-"));
    const env = {
      AWS_ACCESS_KEY_ID: "artifacts-fixture",
      AWS_SECRET_ACCESS_KEY: "artifacts-fixture-secret",
      AWS_SESSION_TOKEN: "",
      AWS_REGION: "us-east-1",
      AWS_ENDPOINT_URL_S3: endpoint,
      AWS_ENDPOINT_URL: endpoint,
      NATIVE_WORKERD_FLEET_OPERATOR_TOKEN: "artifacts-fleet-test-operator-temporary",
      WORKERD_CLUSTER_KEY: Buffer.from(randomBytes(32)).toString("hex"),
      ARTIFACTS_BUNDLED_WORKERD: workerd,
    };
    const prior = Object.keys(env).map((k) => [k, process.env[k]] as const);
    Object.assign(process.env, env);
    const client = new S3Client({ endpoint, region: env.AWS_REGION, forcePathStyle: true });
    const bucket = "fixture-" + randomUUID().slice(0, 12);
    const source = "s3://" + bucket + "/source",
      destination = "s3://" + bucket + "/target";
    const { from, to } = migrationStores(client, source, destination);
    try {
      const deadline = Date.now() + 30000;
      for (;;) {
        try {
          await client.send(new ListBucketsCommand({}));
          break;
        } catch (error) {
          if (Date.now() >= deadline) throw error;
          await Bun.sleep(250);
        }
      }
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
      const config = {
        name: "canvas",
        main: "worker.js",
        compatibility_date: "2026-09-06",
        durable_objects: { bindings: [{ name: "LIBRARIES", class_name: "CanvasLibrary" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["CanvasLibrary"] }],
        r2_buckets: [{ binding: "FILES", bucket_name: "fixture-files" }],
        vars: { ENVIRONMENT: "production", AUTH_MODE: "access" },
      };
      const path = join(stage, "wrangler.jsonc");
      await writeFile(path, JSON.stringify(config));
      await writeFile(join(stage, "worker.js"), fixture);
      const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const port = String(listener.port);
      listener.stop(true);
      const proc = Bun.spawn([celld, "dev", stage, "--no-watch", "--port", port, "--host", "127.0.0.1"], {
        cwd: stage,
        stdout: "ignore",
        stderr: "inherit",
        env: {
          HOME: stage,
          PATH: process.env.PATH,
          CELLD_ESBUILD: resolve(import.meta.dir, "../../node_modules/.bin/esbuild"),
        },
      });
      try {
        const base = "http://127.0.0.1:" + port;
        const until = Date.now() + 20000;
        while (Date.now() < until && proc.exitCode === null) {
          try {
            if ((await fetch(base + "/health")).ok) break;
          } catch {}
          await Bun.sleep(100);
        }
        expect(await (await fetch(base, { method: "POST" })).text()).toBe("saved");
      } finally {
        if (proc.exitCode === null) proc.kill("SIGINT");
        await proc.exited;
      }
      // celld dev stores the fleet's bucket objects, including the actual LTX
      // payloads and metadata, in SQLite. Seed the isolated bucket with these.
      const db = new Database(
        pathToFileURL(join(stage, ".celld/dev/objects.sqlite3")).href + "?mode=ro&immutable=1",
        constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
      );
      try {
        for (const row of db
          .query<
            { key: string; body: Uint8Array; attributes: string },
            []
          >("select key,body,attributes from objects where key not glob 'nodes/*'")
          .iterate()) {
          const metadata: Record<string, string> = {};
          let contentType: string | undefined;
          for (const attr of JSON.parse(row.attributes)) {
            if (attr.kind === "metadata") metadata[attr.name] = attr.value;
            if (attr.kind === "content-type") contentType = attr.value;
          }
          await client.send(
            new PutObjectCommand({
              Bucket: bucket,
              Key: from.key(row.key),
              Body: Buffer.from(row.body),
              Metadata: metadata,
              ContentType: contentType,
            }),
          );
        }
      } finally {
        db.close();
      }
      const opts = { config: path, source, destination, scratch: stage, fleet: true, apply: false };
      await from.put("nodes/fixture.json", { expires_ms: Date.now() + 600000 });
      await expect(migrateFleet(opts)).rejects.toThrow("lease");
      await from.put("nodes/fixture.json", { expires_ms: 1 });
      const before = await inventory(from);
      expect(await migrateFleet(opts)).toMatchObject({ applied: false, cells: 1 });
      expect(await to.keys("")).toEqual([]);
      expect(await migrateFleet({ ...opts, apply: true })).toMatchObject({
        applied: true,
        state: "verified",
        results: [{ cells: 1, kv: 1, alarms: 1, blobs: 1 }],
      });
      await requireFleetMigrationComplete(to);
      expect(await inventory(from)).toEqual(before);
      await expect(migrateFleet({ ...opts, apply: true })).rejects.toThrow("empty");
      const restored = await launchMaintenance({
        project: stage,
        dataDir: join(stage, "recovered"),
        config,
        executable: workerd,
        clusterBucket: workerdBucket(destination),
        workerExtra: `async function handleCell(cell) {
          const s=cell.ctx.storage;
          return Response.json([s.sql.exec("select cast(k as text) as id,hex(body) as body,note from parent").one(),
            s.sql.exec("select count(*) as n from child").one().n,await s.get("fixture"),await s.getAlarm()]);
        }`,
      });
      try {
        expect(
          (await (await restored.call("/cells?class=CanvasLibrary&name=team", { method: "POST" })).json()) as unknown[],
        ).toEqual([{ id: "9007199254740993", body: "00FF", note: "001" }, 1, { items: [1, "OK"] }, alarmAt]);
        expect(await (await restored.call("/blob?bucket=fixture-files&key=demo/file")).text()).toBe("contents");
      } finally {
        await restored.stop();
      }
    } finally {
      client.destroy();
      for (const [key, value] of prior)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      await rm(stage, { recursive: true, force: true });
    }
  },
  180000,
);
