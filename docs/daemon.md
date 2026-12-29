# Artifacts host

Run the full Artifacts application on your machine, including the gallery, coding
agent connection, apps, scripts, storage, and schedules. Start it in a terminal:

```sh
bunx @sidequery/artifacts host
```

Open [localhost:4786](http://127.0.0.1:4786); connect your agent to
`http://127.0.0.1:4786/mcp`. No sign-in is needed in this default local setup.
Saved apps and data survive restarts. Ctrl-C stops the server.

For a background service, install the package globally with
`bun add --global @sidequery/artifacts`, then use:

| Command | What it does |
| --- | --- |
| `artifacts host start` | Start in the background |
| `artifacts host status` | Show whether the service is ready and its URL |
| `artifacts host logs` | Show recent logs |
| `artifacts host stop` | Stop the service, keeping saved data |
| `artifacts host install` | Start now and enable startup at login |
| `artifacts host uninstall` | Stop and remove the service, keeping saved data |
| `artifacts host migrate --check` | Check a stopped celld installation before migration |
| `artifacts host migrate` | Import celld storage into workerd while the host is stopped |
| `artifacts host rollback` | Return a stopped host to its pre-migration celld data |

Background services use launchd on macOS or a systemd user session on Linux.
On Linux, running before login requires user lingering or a system-level service.
`artifacts server` is an alias for `artifacts host` and uses the same state.
See [workerd deployment](workerd-deployment.md) for running a network deployment.

## Local persistent runtime

New installations run the packaged Worker with workerd v1.20261225.1.
The file-based CLI, stdio MCP server, and local preview gallery operate
independently and do not download a Worker runtime.

An existing celld store keeps using celld 0.6.1 until you choose to migrate.
Stop the service, back up its project, and follow the
[offline migration guide](workerd-migration.md). Rollback returns to the data
that celld held at cutover. Later workerd writes stay in the workerd store.

## Foreground server

Run the server in the current terminal:

```sh
artifacts host
```

The default address is `http://127.0.0.1:4786`. `--port` selects another port.
The server keeps its project and native state under the Artifacts data directory;
`--state-dir PATH` overrides that project directory for a foreground run. Press
Ctrl-C to request a graceful stop. SIGTERM uses the same shutdown path.
For a custom Worker configuration or a cluster, follow the
[foreground deployment instructions](workerd-deployment.md).

On first use, the Bun package downloads the selected runtime, verifies the
archive and executable SHA-256 values, and stores the binary in the Artifacts
data directory with user-only permissions. Standalone executables already
include the runtimes. Supported platforms are Apple Silicon macOS and glibc
Linux on arm64 or x64.

## Background service

Use the operating system's user service manager for crash recovery:

```sh
artifacts host start
artifacts host status
artifacts host logs
artifacts host stop
```

`start` uses launchd on macOS and `systemd --user` on Linux. It first verifies
the packaged server assets and selected runtime executable, then registers the
service and waits for owned-process readiness. A manual start does not newly enable
login startup; an existing login setting is retained. `stop` unloads or stops the current job and waits
for graceful shutdown. It retains the server project and all SQLite/KV data.

`status` reports the service manager and four separate facts:

- `installedAtLogin`: the user explicitly enabled future login starts.
- `loaded`: the service definition is currently known to the manager.
- `running`: the manager reports a live main process.
- `ready`: that process published matching PID, port, and state-directory
  readiness, and its loopback health endpoint responds successfully.

The URL appears only when `ready` is true, so an unrelated process on the same
port cannot be reported as this Artifacts service. Service identities include a
stable hash of `ARTIFACTS_DATA_HOME`, which prevents commands for one data root
from stopping the service for another. Two roots still cannot listen on the
same port; `start` checks for that conflict before registration.

`logs` prints the most recent 100 lines from the service log. Select between 1
and 1000 lines with `artifacts host logs --lines N`. Each read is capped at 256
KiB even when the log is larger.

## Start at login

If the server is already running, stop it first. Then start it and opt in to
future login starts:

```sh
artifacts host install
```

Install `@sidequery/artifacts` globally before enabling this option, for example
with `bun add --global @sidequery/artifacts`. The supervisor definition records
the exact Bun executable and absolute installed `src/cli.ts` path. Do not create
a login service from `bunx` or another transient package cache: cleanup or cache
rotation can remove that recorded path.

`artifacts host stop` stops the current process but preserves the login setting,
so the service starts at the next login. Disable login startup, stop the service,
and remove its installed supervisor definition with:

```sh
artifacts host uninstall
```

Run `uninstall` before moving or removing the global package. Enabling login is
never part of package installation, upgrade, or publication.

## Data and configuration

Set `ARTIFACTS_DATA_HOME` to choose a data root. Otherwise Artifacts uses:

- macOS: `~/Library/Application Support/sidequery-artifacts`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/sidequery-artifacts`

The durable native project is under `server`, the managed runtime is under
`runtimes`, and lifecycle state and logs are under `daemon`. On Linux,
`XDG_CONFIG_HOME` selects the systemd user-unit directory when set.

Supervisor definitions forward `ARTIFACTS_DATA_HOME` and, for standalone binaries,
the embedded interpreter/runtime settings. They do not copy the invoking shell's
credentials or other environment variables. The native server binds only to
loopback. Its state is local application data and is not uploaded or backed up
automatically.

For a new host the default database and file directory is `server/.workerd`.
A custom `--state-dir` replaces `server`. Stop the host before backing up or
restoring the entire project. Include any external configuration and protect
the backup as sensitive data. Project exports omit databases, uploaded files,
secrets and schedules.

### Legacy celld storage

Existing celld stores live in `server/.celld/dev`. Keep them intact through
migration and rollback. The following settings affect celld only.

celld stores full copies of an object's database each time the object is unloaded
and started again. The host keeps idle objects in memory, so this happens when the
server restarts or celld unloads objects under memory pressure, not after each idle
period. Setting `CELLD_IDLE_EVICT_S` unloads objects after that many idle seconds,
and every later wake stores more copies. The host deletes copies that are older than
one hour and no longer needed for recovery (`CELLD_LTX_RETENTION_SECS`, default
`3600`). Deletion can take about ten minutes after the next write to that object.
Set `CELLD_LTX_RETENTION_SECS=0` to keep every copy; storage then grows with each
restart.

### Network access

For bucket-backed nodes, TLS, health checks and rollout guidance, see
[workerd deployment](workerd-deployment.md) or the
[legacy celld guide](celld-deployment.md).

For a trusted reverse-proxy deployment, set the Worker binding
`ARTIFACTS_PUBLIC_ORIGIN` to its exact external origin (for example,
`https://artifacts.example`). Generated artifact/script links, file-transfer URLs,
and preview transfer policies use that origin. Request authentication and Origin
checks still use the incoming request. If the proxy terminates TLS, follow
[the trusted proxy instructions](workerd-deployment.md#tls-termination).
Configure the public origin in the deployment's Worker configuration.
Without it, URLs use the request origin.
