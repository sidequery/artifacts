import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolve4 } from "node:dns/promises";
import { S3Client } from "@aws-sdk/client-s3";
import type { NativeDeployment, ProviderResult } from "../../cloudflare/native-worker/types";
import { FleetStore } from "./fleet-store";
import { authorized, WorkerdFleetPublisher, type HostConfig } from "./fleet-workerd";
import { runFleetNode } from "./fleet-node";

export type FleetOperatorOptions = {
  bucket: string;
  config: string;
  token: string;
  endpoint?: string;
  region?: string;
  client?: S3Client;
  nodes?: string[];
  nodeService?: { hostname: string; port: number };
  basePath?: string;
  readinessTimeoutMs?: number;
};

/** A single publisher owns native components and the primary Artifacts graph. */
export class WorkerdFleetOperator {
  private publisher?: WorkerdFleetPublisher;
  private readonly store: FleetStore;
  private readonly basePath: string;
  private pending: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private server?: ReturnType<typeof Bun.serve>;
  constructor(private readonly options: FleetOperatorOptions) {
    if (options.token.length < 32)
      throw new Error("Operator token must contain at least 32 characters");
    this.basePath = options.basePath?.replace(/\/$/, "") ?? "";
    if (this.basePath && !/^\/[a-z0-9/-]+$/.test(this.basePath))
      throw new Error("Invalid operator base path");
    this.store = new FleetStore(
      options.client ??
        new S3Client({
          region: options.region ?? process.env.AWS_REGION ?? "us-east-1",
          endpoint: options.endpoint,
          forcePathStyle: !!options.endpoint,
        }),
      options.bucket,
    );
  }
  async start() {
    const configPath = resolve(this.options.config);
    const host = Bun.JSONC.parse(
      await readFile(configPath, "utf8"),
    ) as HostConfig;
    if (!host.name || !host.main)
      throw new Error("Fleet operator requires the host Worker configuration");
    host.main = resolve(dirname(configPath), host.main);
    if (host.assets)
      host.assets.directory = resolve(
        dirname(configPath),
        host.assets.directory,
      );
    this.publisher = new WorkerdFleetPublisher(this.store, host, this.options.token,
      (publication, scope) => this.adopt(publication, scope));
  }
  serve(options: { hostname?: string; port?: number } = {}) {
    if (!this.publisher || this.server)
      throw new Error("Start the fleet operator once before serving");
    this.server = Bun.serve({
      hostname: options.hostname ?? "127.0.0.1",
      port: options.port ?? 4792,
      maxRequestBodySize: 16 * 1024 * 1024,
      // Allow each node to activate the publication before replying.
      idleTimeout: 255,
      fetch: (request) => this.fetch(request),
    });
    return this.server;
  }
  async fetch(request: Request): Promise<Response> {
    if (!authorized(request.headers.get("authorization"), this.options.token))
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    if (this.stopped)
      return Response.json({ error: "Operator is stopping" }, { status: 503 });
    const url = new URL(request.url);
    if (url.pathname === `${this.basePath}/health` && request.method === "GET")
      return Response.json({ ok: true });
    try {
      if (
        url.pathname === `${this.basePath}/deploy` &&
        request.method === "POST"
      ) {
        return Response.json(await this.deploy(await request.json() as NativeDeployment));
      }
      if (
        url.pathname === `${this.basePath}/host` &&
        request.method === "POST"
      ) {
        // The release hook runs before the nodes on a fresh fleet.
        return Response.json(await this.publishHost(url.searchParams.get("rollout") === "1"));
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (error) {
      // Configuration, compiled modules and platform errors can contain secrets.
      if (error instanceof Error)
        console.error("Workerd fleet publication failed", error.name);
      return Response.json(
        { error: "Fleet publication failed; reconciliation is required" },
        { status: 503 },
      );
    }
  }
  private serial<T>(operation: () => Promise<T>) {
    const result = this.pending.catch(() => {}).then(operation);
    this.pending = result;
    return result;
  }
  private async adopt(publication: string, scope: "host" | "app") {
    // Roll one node at a time. A successful response means both the cluster
    // listener and this publication's application listener are ready.
    const discovery = this.options.nodeService;
    const nodes = discovery ? (await resolve4(discovery.hostname)).map(
      address => `http://${address}:${discovery.port}`,
    ) : this.options.nodes ?? [];
    if (!nodes.length) throw new Error("No fleet nodes available");
    const deadline = Date.now() + (this.options.readinessTimeoutMs ?? 110_000);
    for (const node of new Set(nodes)) {
      const response = await fetch(new URL("/adopt", node), {
        method: "POST", headers: { authorization: `Bearer ${this.options.token}`, "x-artifacts-rollout": scope },
        body: publication, signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())), redirect: "manual",
      });
      if (!response.ok || ((await response.json()) as { publication: string }).publication !== publication) {
        console.error(`Node ${new URL(node).host} rejected adoption of ${publication} (HTTP ${response.status})`);
        throw new Error("Workerd node did not adopt the complete publication");
      }
    }
  }
  async publishHost(waitForNodes = true) {
    const publisher = this.publisher;
    if (!publisher) throw new Error("Start the fleet operator before publication");
    return this.serial(() => publisher.publishHost(waitForNodes));
  }
  async deploy(input: NativeDeployment): Promise<ProviderResult> {
    const publisher = this.publisher;
    if (!publisher) throw new Error("Start the fleet operator before publication");
    if (!this.options.nodes?.length && !this.options.nodeService)
      throw new Error("Configure fleet node discovery before deploying apps");
    return this.serial(() => publisher.deploy(input));
  }
  async close() {
    this.stopped = true;
    await this.pending.catch(() => {});
    await this.server?.stop(true);
  }
}

if (import.meta.main) {
  const token = process.env.NATIVE_WORKERD_FLEET_OPERATOR_TOKEN;
  if (!token) throw new Error("Set NATIVE_WORKERD_FLEET_OPERATOR_TOKEN");
  if (process.argv.includes("--request-host")) {
    const endpoint = process.env.NATIVE_WORKERD_FLEET_RELEASE_URL;
    if (!endpoint) throw new Error("Set NATIVE_WORKERD_FLEET_RELEASE_URL");
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(240_000),
      redirect: "manual",
    });
    if (!response.ok || !((await response.json()) as { ok?: boolean }).ok)
      throw new Error("Fleet host publication failed");
    process.exit(0);
  }
  if (!process.env.WORKERD_CLUSTER_BUCKET) throw new Error("Set WORKERD_CLUSTER_BUCKET");
  if (process.argv.includes("--workerd-node")) {
    await runFleetNode(token);
  } else {
    const operator = new WorkerdFleetOperator({
      bucket: process.env.WORKERD_CLUSTER_BUCKET,
      config: process.env.NATIVE_WORKERD_FLEET_CONFIG ?? "/app/wrangler.jsonc",
      token,
      endpoint: process.env.AWS_ENDPOINT_URL_S3 || process.env.AWS_ENDPOINT_URL,
      region: process.env.AWS_REGION,
      basePath: process.env.NATIVE_WORKERD_FLEET_BASE_PATH,
      nodes: process.env.NATIVE_WORKERD_FLEET_NODES?.split(",").filter(Boolean),
      ...(process.env.NATIVE_WORKERD_FLEET_NODE_SERVICE
        ? {
            nodeService: {
              hostname: process.env.NATIVE_WORKERD_FLEET_NODE_SERVICE,
              port: Number(process.env.WORKERD_ADMIN_PORT ?? 4793),
            },
          }
        : {}),
    });
    await operator.start();
    operator.serve({
      hostname: process.env.NATIVE_WORKERD_FLEET_HOST ?? "127.0.0.1",
      port: Number(process.env.NATIVE_WORKERD_FLEET_PORT ?? 4792),
    });
    const stop = async () => {
      await operator.close();
      process.exit(0);
    };
    process.on("SIGTERM", () => void stop());
    process.on("SIGINT", () => void stop());
  }
}
