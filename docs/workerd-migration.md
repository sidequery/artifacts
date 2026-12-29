# Move a local Artifacts or Canvas host to workerd

The host runs only workerd. It refuses to serve an unmigrated celld 0.6.1
store and prints migration instructions. Upgrading the package does not
convert data. The standalone executable supports the same commands.
Retain the previous release for rollback.

This procedure applies to one stopped host. For [bucket-backed nodes](workerd-fleet-migration.md)
or a [local native Worker operator](native-worker-operator.md#move-an-existing-celld-operator),
use the separate migration procedures. An installation with both a local host
and a native operator needs both migrations. A hosted Cloudflare deployment
does not need conversion.

## Prepare

1. Keep the old executable, configuration, bundled modules and assets. Confirm
   the actual state directory in your service definition. The default is
   `server` inside the [Artifacts data root](daemon.md#data-and-configuration).
   For a custom path, pass the same `--state-dir PATH` to every foreground
   command, including migration and rollback. The path contains `.celld/dev`.
   For Docker, keep mounting the existing volume at `/app/.celld` and follow
   the [container commands](docker.md).
2. Stop inbound writes and deployments. Pause scheduled jobs with external
   effects and record outstanding work. Stop the host and any watchdog that
   can restart it. A stopped service must have no remaining runtime processes.
   After a crash, use the old runtime to finish recovery and stop it cleanly.
3. Back up the **whole stopped project and its private configuration**.
   A project source archive excludes application data. Retain enough space
   on the same filesystem for the recovered databases, the new store and
   file uploads. Temporary data can approach two additional copies of the
   logical databases plus one copy of file data. The source stays intact.
4. Use the new CLI as the same user. Keep your Worker name, storage bindings,
   access settings and private library identity unchanged. Standard installs
   use the packaged Worker. For a custom build, pass `--config FILE` on
   migration and every subsequent foreground start. Use a prebuilt
   [host configuration](workerd-deployment.md) with all extension classes,
   including any additional collectors. Adjacent `.dev.vars` overrides are
   read with celld's single-line quoting rules. Supply required environment
   bindings to the launcher. Protect the generated configuration and data
   directory as secret-bearing files.
5. If you run native apps, update your custom controller settings to the
   `NATIVE_WORKERD_*` names for the [local operator](native-worker-operator.md)
   or [fleet publisher](native-worker-fleet.md). Preserve the operator URL
   and credentials. Migration converts saved provider identities to
   `workerd-local` or `workerd-fleet`.

## Import and check

```sh
# Optional full rehearsal
artifacts host migrate --check
artifacts host migrate
artifacts host start
```

For a foreground installation, stop the process with SIGTERM and use
`artifacts host` for the last step. For a service installed at login,
restore its previous startup setting with `artifacts host install`.
Keep the original public origin, reverse proxy and authentication in place.
Custom launchers must be updated to invoke the new runtime. Their bundled
celld startup scripts do not read the new host's migration receipt.

`--check` is an optional full rehearsal. It performs the same conversion
in a private staging directory and discards it, so it costs an additional
round of local writes. The real command always performs the checks.
It reads committed celld recovery records from `objects.sqlite3`, including
objects that are no longer in memory. It validates SQLite and recovery
records, matches object identities, and uses local maintenance processes to
prepare and verify workerd storage. It does not run uploaded application
code. It returns counts of objects, child databases, KV entries, files and
alarms. It publishes the verified directory by rename after checking that
the source is unchanged. A failed import cannot replace an existing store.

Check these before reopening ingress:

- Compare the gallery, revision history, private and team ownership, shared
  URLs and access restrictions with the original installation.
- Read a known backend record, file and script history. Request fresh upload
  or download URLs. Temporary grants include runtime-specific object IDs.
- Check schedules, credentials, collector history and any native apps. Due
  alarms can run as soon as the new host starts. Reconcile external effects
  before resuming paused work.

Back up the new state as a unit. The host stores workerd data and its
migration receipt in `.workerd` (`workerd` inside the Docker volume).
Keep `artifacts-selected.json` alongside that directory. Staged directories
named `.artifacts-import-*` can remain after a hard interruption. They
are never used for serving. Inspect any interrupted installation offline
before removing scratch data.

## Roll back

Block ingress and stop the new host, including any supervisor or watchdog.
Use the new CLI for the rollback step. For a background host, use these commands.

```sh
artifacts host stop
artifacts host rollback
```

The command verifies the old store's content digest and moves the workerd
directory to the retained path it prints. The source stays intact. This
release cannot run the old store. Reconcile later writes and completed
scheduled actions before restarting. The original alarms may otherwise
repeat actions that workerd already performed.

Restore the **previous release** with its original configuration, Worker
bundle, startup command and store. Revert the native operator separately
if you migrated one. Keep both sets of data until you verify recovery.
Never run the two installations against the same workloads at once.

## If conversion stops

- A live lock, nonempty journal, missing log segment, invalid checksum or
  undrained replication record requires recovery on celld or restoration
  from a consistent backup. Never discard a WAL or edit the receipt to
  force a cutover.
- For an older named object missing its recorded name, pass `--names FILE`
  to migration. The file is a JSON object whose keys are the reported
  `ClassName:source-id` strings and whose values are the original logical
  names. The importer validates the mapping against each source ID.
- Managed artifact and script databases use the standard `canvas` and
  `script` facets. Unrecognized or nested facets, random object IDs and
  nonportable stored capabilities require an application-specific transfer.
  Check custom code that stores raw object IDs or ETags. The new runtime
  assigns new IDs and file ETags. Artifacts remaps its file keys and
  preserves displayed upload dates.
- If a binding, name or identity check fails, restore the matching
  configuration. Do not start an empty installation over a partial restore.
