# Native Worker apps on a workerd fleet

The `celld-fleet` provider name and the operator URL are stored with each app.
Keep both when migrating. Choose the engine with `NATIVE_FLEET_RUNTIME`.
The Cloudflare provider is independent.

**Existing deployment?** Stop all writers and follow the
[fleet migration guide](workerd-fleet-migration.md) with `--fleet` before
starting the new nodes. Use a disjoint S3 prefix. Retain the original prefix,
configuration, credentials and binaries offline until the cutover is verified.
An incomplete transfer or a migration for a standalone host blocks fleet startup.

## How a workerd fleet runs

Each node runs one managed host and one private workerd process per native
app. The host and each app form separate clusters across the same machines.
This lets an app change code without stopping the controller that requested
the change. Budget memory, file descriptors and peer ports for every app
on every machine. Only the managed host has a public-facing HTTP listener.
The authenticated local router streams HTTP bodies and WebSocket upgrades.

Native apps keep their original resource IDs, secret declarations and
Durable Object aliases. Each app's cluster runs its own cron and queue
handlers. workerd uses its own retry and missed-occurrence rules, so handlers
must tolerate retries. Cluster writes wait for the bucket. Plan for bucket
latency and test the [workerd cluster requirements](https://github.com/cloudflare/workerd/blob/v1.20261225.1/site/docs-site/content/docs/cluster.md).
Clustering, cron, queues, D1, KV and R2 are experimental. Use trusted apps
only, isolate the private network and keep unauthenticated clients away
from peer and administration ports.

## Configure the publisher and nodes

Use the `fleet-operator` image for both roles. Its entrypoint runs
`scripts/native-worker/fleet.ts` with the arguments below. When running from
source, use `bun scripts/native-worker/fleet.ts` and the same flags.

Set these on the publisher and every node.

| Variable | Value |
|---|---|
| `NATIVE_FLEET_RUNTIME` | `workerd` |
| `WORKERD_CLUSTER_BUCKET` | One S3 URL such as `s3://example/artifacts-prod`. Use an empty dedicated prefix for a new installation. |
| `NATIVE_CELLD_FLEET_OPERATOR_TOKEN` | Same private credential, at least 32 characters. |
| `AWS_REGION`, `AWS_ENDPOINT_URL_S3` | Region and optional custom S3 endpoint. Configure bucket access for both the AWS SDK and workerd. |

Publisher settings

| Variable | Value |
|---|---|
| `NATIVE_CELLD_FLEET_CONFIG` | Prepared host configuration with the built Worker and its assets. Defaults to `/app/wrangler.jsonc`. |
| `NATIVE_CELLD_FLEET_HOST`, `NATIVE_CELLD_FLEET_PORT` | Operator listener. Defaults to loopback, port 4792. |
| `NATIVE_CELLD_FLEET_BASE_PATH` | Optional prefix for `/deploy`, `/health` and `/host`. |
| `NATIVE_CELLD_FLEET_NODES` | Comma-separated private administration URLs, for example `http://10.0.0.1:4793,http://10.0.0.2:4793`. |
| `NATIVE_CELLD_FLEET_NODE_SERVICE` | Instead of a static list, use a headless DNS name with one IPv4 address per node. Uses `WORKERD_ADMIN_PORT`. |

Configure the host Worker with `NATIVE_CELLD_TRUSTED_APPS=true` and
`NATIVE_CELLD_FLEET_OPERATOR_URL` (HTTPS, with any path prefix and a trailing
slash, or HTTP on loopback). The publisher injects the operator credential.
For a network deployment set `ENVIRONMENT=production` and configure
[authentication](authentication.md) before allowing traffic. The packaged
local template bypasses sign-in. Mount the prepared configuration and keep
its relative paths valid, or use absolute paths inside the publisher image.

Node settings

| Variable | Value |
|---|---|
| `WORKERD_CLUSTER_KEY` or `WORKERD_CLUSTER_KEY_FILE` | Same private 32-byte cluster key in hex on all nodes. |
| `WORKERD_CLUSTER_ADDR` | This machine's private IPv4 address and host peer port, for example `10.0.0.1:7000`. |
| `WORKERD_ADMIN_PORT` | Authenticated operator administration on the same address, default 4793. |
| `WORKERD_APP_PORT_BASE` | Beginning of the private peer port range, default 7100. Reserve one contiguous port per app. |
| `WORKERD_HTTP_HOST`, `NATIVE_CELLD_FLEET_NODE_PORT` | Managed application listener. Defaults to loopback, port 4786. |
| `WORKERD_NODE_ROOT` | Private writable per-node state directory, default `/state`. Never share it across nodes. |

## Deploy and recover

1. Run one publisher without arguments. It serializes releases. On a new
   installation, use the same image with `--request-host` and set
   `NATIVE_CELLD_FLEET_RELEASE_URL` to the publisher's `/host` URL. This
   publishes the host before any nodes start. A verified fleet import has
   already performed this step.
2. Run each node under a supervisor with `--workerd-node`. Restart it on
   failure. Let SIGTERM drain the managed host and then its apps before
   killing the supervisor. Allow at least 100 seconds for the full shutdown.
   Route traffic only when authenticated `GET /ready` on the administration
   port returns 200. This means the managed host can serve requests, including
   repair operations. A failed app appears in `degradedApps` and its routes
   return 503. The node rejects `POST /adopt` for a partial rollout and reports
   a null `publication` until all apps are ready. Check that all nodes report
   the same non-null publication ID before declaring the rollout complete.
3. Use the gallery or MCP as usual. The publisher writes immutable modules,
   assets, secrets and manifests before conditionally selecting a new
   publication in `artifacts-workerd/current.json`. Treat the entire bucket
   and node directory as confidential. Never edit the registry or reuse the
   data prefixes for another deployment. Node adoption runs sequentially.
4. For a host release, run the new publisher and use `--request-host` with
   the release URL ending in `/host?rollout=1` to wait for rolling adoption.
   Upgrade node binaries separately, one at a time. Keep versions mutually
   compatible until all nodes agree. Finish a host rollout before deploying
   apps. Each node retains the active and previous host releases and shares
   unchanged files between them. On restart, the node verifies a surviving
   child's PID and command before stopping it. If the PID now belongs to a
   different process, startup stops without signalling that process.
5. Failed app adoption leaves the controller in `recovery-required`. Fix the
   failing node and use `app_reconcile` to reapply the saved deployment.
   Republish known-good host code to recover a failed host release. Reverting
   code keeps current data, including any writes by the newer code.
6. Before accepting new writes you can roll back by stopping all workerd
   nodes and the publisher, then restarting the retained celld deployment.
   After accepting writes, restoring the frozen source would lose those
   changes. Reconcile them explicitly before any rollback.

The two-node integration test uses an isolated S3 fixture with the credentials
in `scripts/native-worker/fleet.test.ts`. Set `FLEET_TEST_S3_ENDPOINT` and
`WORKERD_BIN` to the fixture endpoint and the pinned executable.

```sh
NATIVE_WORKER_FLEET=1 NATIVE_FLEET_RUNTIME=workerd bun test scripts/native-worker/fleet.test.ts --timeout 300000
```

## Existing celld fleets and rollback

The `celld-fleet` provider runs native apps on the same bucket-backed fleet as
Artifacts. Use pinned celld 0.6.1 and one authenticated publisher. The publisher
has no local app databases: native storage and the deployment registry remain
in the fleet bucket, and the `NativeApps` controller retains source, secrets,
resource identities and desired deployment state.

### Deployment

Build the Docker `fleet-operator` target alongside the ordinary `runtime`
target. CI publishes `ghcr.io/sidequery/artifacts:fleet-sha-<commit>` and
`ghcr.io/sidequery/artifacts:sha-<commit>` for the same source commit.

Start the publisher with these environment variables:

| Variable | Purpose |
| --- | --- |
| `CELLD_BUCKET` | Existing S3 fleet bucket, including its prefix when used. |
| `AWS_REGION` | Bucket region; normal AWS credentials or workload identity apply. |
| `NATIVE_CELLD_FLEET_OPERATOR_TOKEN` | Private service credential, at least 32 characters. |
| `NATIVE_CELLD_FLEET_CONFIG` | Prepared Artifacts Wrangler configuration; default `/app/wrangler.jsonc`. |
| `NATIVE_CELLD_FLEET_NODE_SERVICE` | Headless DNS name returning all node IPs. |
| `NATIVE_CELLD_FLEET_NODE_PORT` | Public Worker port for adoption checks; default `4786`. |
| `NATIVE_CELLD_FLEET_NODES` | Alternative: comma-separated node URLs for adoption checks. |
| `NATIVE_CELLD_FLEET_HOST` | Listener interface; default loopback. |
| `NATIVE_CELLD_FLEET_PORT` | Listener port; default `4792`. |
| `NATIVE_CELLD_FLEET_BASE_PATH` | Optional HTTP path prefix. |

Controller vars must include `NATIVE_CELLD_TRUSTED_APPS=true`, the same private
token in `NATIVE_CELLD_FLEET_OPERATOR_TOKEN`, and its URL in
`NATIVE_CELLD_FLEET_OPERATOR_URL`. Use HTTPS or loopback HTTP. Declare native
apps only for admitted, trusted users; the runtime's isolation contract is
unchanged by this provider.

Run one publisher replica with a Recreate rollout. It serializes both app
updates and host releases. A release hook sends authenticated `POST /host`
through that service using the publisher image's `--request-host` command and
`NATIVE_CELLD_FLEET_RELEASE_URL`. The hook runs after the publisher becomes
ready and before celld nodes start. Host publication does not wait for nodes,
so a fresh empty bucket can bootstrap. App publication verifies adoption on
every discovered node before reporting activation.

All publisher HTTP requests require its bearer token. `GET /health` reports
publisher readiness; `POST /deploy` accepts the existing `NativeDeployment`
contract. Management credentials and root host configuration never enter an
authored app's environment.

### Publication and recovery

celld 0.6.1 has one fleet-wide default pointer. The publisher runs candidate
`celld deploy` commands in separate staging prefixes, copies their immutable
modules and manifests, then publishes the named app pointers and native queue
attachments. It adds private service bindings to the host, preserves Artifacts
as the default, and conditionally commits the host pointer. Its deployment
registry is part of that host manifest, so later host releases preserve apps.
An intervening default-pointer change fails publication instead of overwriting
another release. Do not publish directly into this fleet with plain `celld
deploy`; all changes must use the coordinated publisher.

The controller persists desired revisions before calling the publisher.
Interrupted or failed publication remains `recovery-required`; use
`app_reconcile` to resume the same revision and retained resources. Source
restoration retains current data and current app secrets. Source revisions do
not roll back databases, files, queue delivery or application schema changes.
Native queue attachment and code publication can be partial until recovery
finishes; event handlers must tolerate retries.

The host owns the union of app cron expressions because celld 0.6.1 does not
automatically fire a cohosted Worker's cron. It invokes generated scheduler
entrypoints in each app's native environment and waits for `waitUntil` work.
The controller remembers successful/no-retry occurrences, so another app's
retry does not rerun already completed cron handlers. Interrupted occurrences
retain the normal possibility of repeated side effects.

HTTP and WebSocket responses use native service bindings. Public upgrades
still require an ingress that supports WebSockets. The gallery uses an HTTP
event stream for its live updates, including behind HTTP-only load balancers.

### Validation

`NATIVE_WORKER_FLEET=1 bun test scripts/native-worker/fleet.test.ts --timeout
240000` uses a disposable S3-compatible fixture and two pinned celld nodes.
It verifies native storage, queues and cron delivery, private/team isolation,
credential stripping, invalid drafts, source/host updates, and node/publisher
restart. Configure `FLEET_TEST_S3_ENDPOINT` for the fixture. These tests do not
write to the production bucket.
