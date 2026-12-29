import { expect, test } from "bun:test";

test.skipIf(!process.env.FLEET_OPERATOR_DOCKER_IMAGE)(
  "fleet publisher image runs both pinned runtimes and sends host releases through the authenticated singleton",
  async () => {
    const image = process.env.FLEET_OPERATOR_DOCKER_IMAGE!;
    const token = "fleet-image-fixture-token-with-32-characters";
    let received = false;
    const server = Bun.serve({
      hostname: "0.0.0.0",
      port: 0,
      fetch(request) {
        expect(new URL(request.url).pathname).toBe("/api/native-operator/host");
        expect(request.method).toBe("POST");
        expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
        received = true;
        return Response.json({ ok: true });
      },
    });
    try {
      for (const [binary, expected] of [["celld", "celld 0.6.1"], ["workerd", "workerd 2026-12-25"]] as const) {
        const version = Bun.spawn(
          [
            "docker",
            "run",
            "--rm",
            "--entrypoint",
            `/usr/local/bin/${binary}`,
            image,
            "--version",
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const [output] = await Promise.all([
          new Response(version.stdout).text(),
          new Response(version.stderr).text(),
        ]);
        expect(await version.exited).toBe(0);
        expect(output.trim().split(/\r?\n/)).toContain(expected);
      }
      const job = Bun.spawn(
        [
          "docker",
          "run",
          "--rm",
          "--add-host",
          "host.docker.internal:host-gateway",
          "-e",
          `NATIVE_CELLD_FLEET_OPERATOR_TOKEN=${token}`,
          "-e",
          `NATIVE_CELLD_FLEET_RELEASE_URL=http://host.docker.internal:${server.port}/api/native-operator/host`,
          image,
          "--request-host",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [, diagnostic] = await Promise.all([
        new Response(job.stdout).text(),
        new Response(job.stderr).text(),
      ]);
      expect(await job.exited, diagnostic).toBe(0);
      expect(received).toBe(true);
    } finally {
      server.stop(true);
    }
  },
  30_000,
);
