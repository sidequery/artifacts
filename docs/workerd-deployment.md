# Self-host Artifacts with workerd

For a single user, start with [the host command](daemon.md) or
[Docker](docker.md). The host runs only workerd v1.20261225.1. The same
Worker serves the gallery, HTTP MCP, artifact backends, files, and schedules.

For an existing celld installation, choose the migration path **before**
starting a new deployment.

| Existing deployment | Procedure |
| --- | --- |
| Local host, standalone executable, or Docker volume | [Offline migration and rollback](workerd-migration.md) |
| Bucket-backed celld cluster | [Fleet migration](workerd-fleet-migration.md) |
| Separately deployed native apps | [Local operator](native-worker-operator.md) or [fleet publisher](native-worker-fleet.md), in addition to the host migration |

## Choose a storage mode

- **Standalone** keeps each Durable Object's SQLite database and the files
  behind the R2 binding on the host. One process owns each state directory.
  Stop it before backing up or restoring the directory.
- **Cluster** uses an object store and a private peer network. Each instance
  needs its own writable state directory. A write waits for the bucket to
  acknowledge it, so bucket latency affects interactive requests and jobs.
  Use a new, dedicated prefix and keep it stable. A cluster does not pick up
  an existing standalone directory or celld bucket.

workerd marks [clustering](https://github.com/cloudflare/workerd/blob/v1.20261225.1/site/docs-site/content/docs/cluster.md),
[Dynamic Workers](https://github.com/cloudflare/workerd/blob/v1.20261225.1/site/docs-site/content/docs/services/dynamic-workers.md),
static assets, D1 and R2 as experimental. Artifacts enables these features
when launching the runtime. Dynamic Workers execute uploaded code in V8
isolates within the host process. Restrict author access to people you trust.
Use a VM or a separate hardened sandbox for untrusted code. See the
[workerd security model](https://github.com/cloudflare/workerd/blob/v1.20261225.1/site/docs-site/content/docs/security.md).

## Prepare a network deployment

The ordinary host starts in local mode with no sign-in. To serve a team, use a
production configuration and run the foreground command under a supervisor.
The built-in startup-at-login service manages the default local configuration.

1. Use the [Docker image](docker.md) or build the application from a source
   checkout with Bun 1.4 or newer.

   ```sh
   bun install --frozen-lockfile
   bun run build:package
   ```

2. Keep the prebuilt JavaScript, imported WASM modules and asset directory
   together. In a source build, start from `dist/host/wrangler.jsonc`, the
   prepared host template. Alternatively, `bun run prepare:host` generates
   `wrangler.host.jsonc` from the root Wrangler file. Copy the template to
   a private location outside the build outputs before adding deployment settings. Set `main` to the path of `dist/worker-app/worker.js` and
   `assets.directory` to `dist/cloudflare/assets`. Paths resolve relative to
   the configuration file. Absolute paths also work. In the container keep
   the paths relative to `/app/wrangler.jsonc`.
3. Keep the Worker name, Durable Object classes, migrations, and storage
   bindings. These identify saved data. Set `vars.ENVIRONMENT` to
   `production` and `vars.ARTIFACTS_PUBLIC_ORIGIN` to the external HTTPS
   origin without a path.
   [Configure sign-in](authentication.md#configure-workerd) before admitting
   traffic. A new Better Auth database needs an explicit schema bootstrap.
4. Protect the configuration and state directory as sensitive data. Supply
   credentials through the supervisor's secret store. For a binding such as
   `BETTER_AUTH_SECRET`, add its name to the top-level `secrets.required`
   array and pass the matching environment value to the host. Declare each
   name once, either as a variable or as a secret.
5. Start the host with your prepared config. For example, on a machine with
   the CLI installed, use a writable project directory and a read-only
   configuration file.

   ```sh
   artifacts host --config /etc/artifacts/wrangler.jsonc \
     --state-dir /var/lib/artifacts/server --port 4786
   ```

   From a checkout, use `bun run artifacts host` with the same arguments.
   The launcher generates `workerd.capnp` in the project and supplies the
   Worker Loader, storage and assets bindings. Edit the input configuration
   and restart to change settings. Directly serving the Wrangler file omits
   the native Worker Loader configuration that artifact backends need.
   Use a [native Worker](native-workers.md) for custom services, queues or
   cron triggers. Scheduled managed artifacts use Durable Object alarms.
6. Terminate TLS at a proxy on the host and forward application traffic to
   `127.0.0.1:4786`. In Docker, publish the application port only to the proxy.
   [Preserve the external request origin](#tls-termination), allow long-lived
   gallery streams and configure [file transfers](files.md#mcp-file-transfers).
   Verify `/health`,
   an unauthenticated `/mcp` challenge, sign-in, private library access and
   an authenticated MCP request before opening ingress.

### TLS termination

Browser requests can fail with `403 Origin is not allowed` if workerd sees
HTTP after the proxy accepted HTTPS. Configure the proxy to preserve the
external `Host`, discard any client-supplied `X-Forwarded-Proto` header and
set that header to the scheme it accepted. Restrict the application listener
to this proxy. Then add this top-level setting to the host configuration.

```json
{
  "artifacts_workerd": { "forwarded_proto_header": "X-Forwarded-Proto" }
}
```

Leave this setting out when accepting direct requests. `ARTIFACTS_PUBLIC_ORIGIN`
sets the origin of generated links. It does not change the incoming request's
scheme or authorize another browser origin.

### Private service access

workerd permits outbound connections to public destinations by default.
To reach a private identity provider or another internal service, add its
exact origin to `artifacts_workerd.private_origins` in the same configuration.
For example, `["https://oidc.example.internal", "http://127.0.0.1:4100"]`
enables only those two origins in addition to the default public network.
Use an HTTP or HTTPS origin without credentials, a path, query or wildcard.
Internal HTTPS endpoints need a certificate trusted by workerd's browser CA
bundle. Grant only the access required by the deployment.

The local runner collector uses `RUNNER_STATUS_URL` and, if needed,
`SYSTEM_STATS_URL` in the host's `vars`. The launcher routes the collector's
status paths and the sampler's `/metrics` path to the configured loopback
services. The native operator has its own routes. Verify connectivity to the
services your installation uses before switching traffic.

## Start a cluster

For a cluster **without a native app publisher**, use the same application
bundle and production configuration on each node. For managed native Workers,
use the [fleet operator](native-worker-fleet.md) to publish and start the
host and apps together. Give each deployment its own bucket prefix.

1. Provision a bucket with conditional writes and consistent reads and lists.
   Review [workerd's storage guarantees](https://github.com/cloudflare/workerd/blob/v1.20261225.1/site/docs-site/content/docs/guarantees.md).
   Limit credentials to this cluster's prefix. The runtime tests the storage
   guarantees at startup.
2. Set `WORKERD_CLUSTER_BUCKET` on every node to the same bucket and prefix,
   for example `s3://my-bucket/artifacts-production`. Provide the matching
   storage credentials and endpoint. For R2 use `AWS_REGION=auto` and your
   account's S3 endpoint in `AWS_ENDPOINT_URL`.
3. Provision one shared key of at least 32 random bytes. Inject it as
   `WORKERD_CLUSTER_KEY` or point `WORKERD_CLUSTER_KEY_FILE` to a protected
   file. Keep it out of shell history. To rotate the key, stop all nodes
   before restarting them with the new key.
4. Use a private, encrypted network for peer traffic. workerd authenticates
   peers but sends traffic in plaintext. Restrict each peer listener to the
   other nodes, keep clocks synchronized, and give every node a distinct,
   reachable address. Start each instance under a restarting supervisor.
   The following example uses the private address `10.0.0.1`.

   ```sh
   artifacts host --config /etc/artifacts/wrangler.jsonc \
     --state-dir /var/lib/artifacts/cluster --port 4786 \
     --cluster-addr 10.0.0.1:7000
   ```

5. Probe `GET /ready` on the **private cluster listener** for a 200 response.
   Keep that listener off the public network. Check the application separately
   on its HTTP port and route users only through the authenticated frontend.

## Maintain the deployment

Keep the same state directory, storage identifiers and authentication settings
across upgrades. Back up data and configuration together. Restoring an artifact
revision changes source only. Rolling back a runtime also requires a compatible
store and application schema.

For a cluster, stage compatible code on every node. Drain one node with
SIGTERM, start the replacement and wait for both readiness and application
health before moving to the next node. Allow time for handoff before forcing
termination. workerd's default cluster stop timeout is eight seconds.
Keep the configured drain time and shutdown delay within the launcher's
45-second shutdown grace period. Allow the supervisor more than 45 seconds. A crash
can delay recovery until the old lease expires, about 20 seconds. Keep old and
new RPC contracts compatible during a rollout. Complete a runtime upgrade on
every node before changing Durable Object namespaces.

See [workerd cluster operations](https://github.com/cloudflare/workerd/blob/v1.20261225.1/site/docs-site/content/docs/cluster.md)
for storage provider settings, handoff, and recovery behavior.
