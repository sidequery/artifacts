# syntax=docker/dockerfile:1
FROM oven/bun:1.4.0 AS build
WORKDIR /src
COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile
# Reuse the pinned runtime downloads when only application code changes.
COPY src/local/managed-runtime.ts src/local/workerd-runtime.ts src/local/celld-runtime.ts ./src/local/
COPY scripts/prepare-container.ts scripts/prepare-celld.ts ./scripts/
COPY wrangler.jsonc ./
RUN bun run scripts/prepare-container.ts
COPY . .
RUN bun run build:cloudflare --minify \
    && bun build src/cli.ts --target=bun --outfile=dist/container/cli.js \
    && bun build scripts/native-worker/fleet.ts --target=bun --outfile=dist/container/fleet.js \
    && find dist/worker-app -name '*.map' -delete \
    && mkdir -p /state

FROM oven/bun:1.4.0 AS fleet-operator
WORKDIR /app
COPY --from=build /src/dist/container/bin/ /usr/local/bin/
COPY --from=build /src/dist/container/fleet.js /app/fleet.js
COPY --from=build /src/dist/worker-app/ /app/dist/worker-app/
COPY --from=build /src/dist/cloudflare/assets/ /app/dist/cloudflare/assets/
COPY --from=build /src/dist/container/wrangler.jsonc /app/wrangler.jsonc
ENV WORKERD_BIN=/usr/local/bin/workerd CELLD_BIN=/usr/local/bin/celld CELLD_ESBUILD=/usr/local/bin/esbuild
USER 65532:65532
EXPOSE 4792
STOPSIGNAL SIGTERM
ENTRYPOINT ["bun", "/app/fleet.js"]

FROM gcr.io/distroless/cc-debian13:nonroot AS runtime
LABEL org.opencontainers.image.source="https://github.com/sidequery/artifacts" \
      org.opencontainers.image.description="Sidequery Artifacts with workerd" \
      org.opencontainers.image.licenses="MIT"
# Keep the old volume mount so the host can recognize existing celld installs.
COPY --from=build --chown=65532:65532 /state/ /app/.celld/
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /src/dist/container/cli.js /app/src/cli.js
COPY --from=build /src/scripts/container-entrypoint.js /app/entrypoint.js
COPY --from=build /src/package.json /app/package.json
COPY --from=build /src/dist/container/bin/ /usr/local/bin/
COPY --from=build /src/dist/worker-app/ /app/dist/worker-app/
COPY --from=build /src/dist/cloudflare/assets/ /app/dist/cloudflare/assets/
COPY --from=build /src/dist/container/wrangler.jsonc /app/wrangler.jsonc
ENV ARTIFACTS_CONTAINER=1 ARTIFACTS_DATA_HOME=/app/.celld \
    ARTIFACTS_BUNDLED_WORKERD=/usr/local/bin/workerd \
    ARTIFACTS_BUNDLED_CELLD=/usr/local/bin/celld \
    ARTIFACTS_BUNDLED_ESBUILD=/usr/local/bin/esbuild \
    CELLD_ESBUILD=/usr/local/bin/esbuild CELLD_LTX_RETENTION_SECS=3600 \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
WORKDIR /app
USER 65532:65532
VOLUME ["/app/.celld"]
EXPOSE 4786
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/bun", "/app/entrypoint.js"]
CMD ["host", "--state-dir", "/app/.celld"]
