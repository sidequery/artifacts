# Run Artifacts in Docker

Run the full Artifacts application in a container, with apps and data stored in
a persistent volume. The image supports Linux amd64 and arm64; no Bun installation
is required on the host.

```sh
docker run -d --name artifacts --restart unless-stopped \
  --stop-timeout 60 \
  -p 127.0.0.1:4786:4786 \
  -v artifacts-data:/app/.celld \
  ghcr.io/sidequery/artifacts:latest
```

Open [localhost:4786](http://127.0.0.1:4786); the MCP endpoint is
`http://127.0.0.1:4786/mcp`. The named volume preserves apps, databases, files,
and schedules across container replacements. Stop the container before backing
up the volume. Allow 60 seconds for graceful shutdown.

## Upgrade a celld volume

Keep mounting the **same volume at the same path**. The image runs only
workerd v1.20261225.1. Its data lives under `/app/.celld/workerd`. The host
refuses startup if it finds an unmigrated store in `/app/.celld/dev`.
Keep the previous image and its configuration for rollback.

Stop the old container and disable any other supervisor that might restart it.
Back up the entire stopped volume and the deployment configuration. Using the
new image with that volume, run the migration. Set `IMAGE` to the new
image's pinned tag or digest. An optional rehearsal adds a full round of
temporary writes. The migration verifies its results even if you skip the
rehearsal.

```sh
docker stop -t 60 artifacts
# Optional rehearsal
docker run --rm -v artifacts-data:/app/.celld "$IMAGE" migrate --check
docker run --rm -v artifacts-data:/app/.celld "$IMAGE" migrate
```

Replace the stopped container with one using the same pinned image and
volume as the migration. Supply the same custom configuration mount and
`--config FILE` option, if any, at migration and startup. Follow the
[validation steps](workerd-migration.md) before allowing writes. For a
bucket-backed fleet use [fleet migration](workerd-fleet-migration.md).

To prepare a rollback, stop the new container and keep ingress closed.

```sh
docker run --rm -v artifacts-data:/app/.celld "$IMAGE" rollback
```

The command retains workerd data separately. Reconcile any later writes
and scheduled actions before running the previous image with the original
volume and configuration.

## Configure network access

The image listens on `0.0.0.0:4786` inside the container. The default
configuration runs without sign-in. Publish to loopback only and keep
untrusted containers off its network.

For network access, follow [workerd deployment](workerd-deployment.md).
Mount a prepared configuration read-only at `/app/wrangler.jsonc`, set
`ENVIRONMENT` to `production`, and [configure authentication](authentication.md#configure-workerd).
Use `dist/worker-app/worker.js` for `main` and `dist/cloudflare/assets` for the
assets directory. The file must be readable by UID 65532. Variables passed
with `docker -e` do not replace Wrangler `vars`.

The image runs `artifacts host` by default. Pass host options or a subcommand
directly after the image name, for example `"$IMAGE" --port 4787`.

## Build and publish the image

The image includes the Bun launcher, packaged Worker and workerd.
The distroless runtime runs as UID/GID 65532
without Node, a shell, or a `node_modules` directory.

For maintainers working from a source checkout:

```sh
docker build -t artifacts:local .
bun install --frozen-lockfile
ARTIFACTS_DOCKER_IMAGE=artifacts:local bun test scripts/docker.integration.test.ts
```

CI builds and tests both image architectures on pushes and pull requests. Image
publishing waits for the application, executable, and Docker checks to pass. Pushes
to `main` publish `latest` and `sha-<full-commit>`; `v*` tags publish the matching
tag and commit tag. Pin a commit tag or image digest for repeatable deployments.
The package is public; CI checks anonymous access and fails if the
image is private. When publishing under a different package name, a package
administrator must set its visibility to **Public** in GitHub package settings
after the first push.
