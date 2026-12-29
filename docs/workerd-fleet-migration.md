# Move a celld fleet to workerd

Use this procedure for a bucket-backed Artifacts installation on celld 0.6.1.
For a single-machine installation, use the [offline migration guide](workerd-migration.md).
The two migration tools have different destinations. A workerd cluster does
not import a standalone workerd data directory.

The fleet importer reads a stopped deployment and writes a **separate, empty**
S3 bucket or prefix. It leaves the source intact. It uses a temporary private
workerd cluster to write the new databases, alarms and object bodies through
the runtime. It never starts a user Worker. Both the source and the new
cluster contain sensitive data. Restrict bucket access accordingly.

## Prepare for downtime

1. Retain the complete source bucket, configuration, credentials, binaries
   and any local peer recovery data. Take a consistent backup before cutover.
   Reconcile interrupted native deployments, drain queues, suspend releases
   and stop ingress. Send SIGTERM to every source node and wait for a clean
   drain. Stop the publisher and supervisors and allow all node leases to
   expire. After a crash, complete recovery on celld before migrating.
   Keep both old and new fleets stopped during the import.
2. Use an Artifacts checkout with its locked dependencies, Bun and Node.js
   22 or newer on PATH. Node decodes V8 values from Durable Object storage.
   Supply a prebuilt Wrangler configuration for the new host with the same
   Worker name, object classes and resource identities. Include the production
   sign-in and access settings, static assets and modules. Keep the original
   native operator URL and trust policy when applicable. Rename the
   controller and publisher settings to the
   [`NATIVE_WORKERD_*` names](native-worker-fleet.md). The import converts
   saved provider identities to `workerd-fleet`. Leave out the source's
   internal service bindings and cron fanout. The new fleet binds native
   apps through its private router.
3. Provide an existing, private scratch directory with enough room for the
   stored recovery records and R2 bodies plus the decoded SQLite databases,
   indexes and temporary runtime. The command removes its own scratch tree
   on normal success or failure. After interruption check for a leftover
   `artifacts-fleet-import-*` directory before reusing the machine.
4. Use a read-only source and a writable destination on the same S3 endpoint,
   with conditional object writes, consistent reads and listings. Configure
   credentials recognized by both the AWS SDK and workerd. Set `AWS_REGION`
   and, for an S3-compatible service such as R2, `AWS_ENDPOINT_URL_S3`.
   For a different provider or region, first make a frozen S3 copy containing
   the same relative keys, bytes, content headers and custom metadata.
   Check the copy against the backup. Never import just the visible R2 files.
   Use a dedicated destination prefix with no other publishers or instances.

## Inspect and import

Set the locations on the migration machine. `CELLD_BUCKET` identifies only
the read-only migration source. Supply `WORKERD_CLUSTER_KEY`
securely from the target deployment. The native fleet also needs
`NATIVE_WORKERD_FLEET_OPERATOR_TOKEN` at publication.

```sh
export CELLD_BUCKET=s3://example/artifacts-old
export WORKERD_CLUSTER_BUCKET=s3://example/artifacts-new
export ARTIFACTS_MIGRATION_CONFIG=/srv/artifacts/wrangler.jsonc
export ARTIFACTS_MIGRATION_SCRATCH=/mnt/private-scratch
bun scripts/native-worker/migrate-fleet.ts --fleet
```

Pass `--fleet` for the [native fleet publisher](native-worker-fleet.md).
Omit it from **both** commands for a plain managed host started with
`artifacts host --cluster-addr`. The layouts differ. Native fleet apps
require the publisher.

The first command downloads and checks the source without writing to the
destination. It reports a source fingerprint, object count, source bytes,
recovered cell count and app count. If old records lack actor names, set
`ARTIFACTS_MIGRATION_NAMES` to a private JSON file mapping
`ClassName:celld-id` to the original logical name. The importer validates
each name against the old identity. Set `ARTIFACTS_MIGRATION_FACETS` to a
JSON file containing an array of additional nonstandard facet names. An object created with a random ID has
no such name and requires a separate application-level export.

After reviewing the counts, run the import against the same stopped source.

```sh
bun scripts/native-worker/migrate-fleet.ts --fleet --apply
```

The importer checks conditional reads and compares source inventory before
and after the transfer. It checks SQL row values, relationships, KV values,
file bytes, metadata and alarm registration. It includes retired native
resource identities and verifies active app revisions against the celld
registry. A native fleet publishes the host and its apps together after
copying the data. The command prints per-cluster counts and changes
`artifacts-migration.json` to `verified` only after verification. Check the
reported fingerprint against the first command.

Keep the destination offline after any error or interruption. A nonempty
destination cannot be reused by the importer. Correct the source or
configuration, then use a fresh prefix. Do not override a failed receipt.
The preflight does not run target SQL or verify API compatibility. A schema
with virtual tables, circular foreign keys, unavailable SQL extensions, an
unknown facet name or unsupported structured-clone values may require an
application export before the transfer can finish. For pending queue
messages or unresolved replication bundles, restore and drain celld first.
An alarm already due at import is rearmed at least 60 seconds ahead to keep
the maintenance Worker from consuming it. Review overdue work before
enabling the production fleet.

## Cut over and roll back

Start the target with fresh node directories and the same destination prefix,
cluster key, configuration and operator URL used for migration. Follow the
[native deployment instructions](native-worker-fleet.md) when using the
publisher. Check peer readiness, sign-in, saved source and older revisions,
private links, one existing file, backend data, scheduled runs and native app
routing before reopening ingress. Activation can start scheduled work even
while public traffic is blocked. Expect bucket latency on committed writes.

For rollback, block ingress and stop every new node and publisher before
restoring the previous release with its original configuration and prefix. The old fleet
has no copy of changes made after import. Capture and reconcile new writes
and external effects first. Never let two fleets run the same schedules
concurrently.
