import { expect, test } from "bun:test";
import { once } from "node:events";
import { fleetRouter } from "./fleet-router";

test("fleet service streams responses and WebSockets only to the active revision without forwarding management credentials", async () => {
  const token = "fleet-fixture-token-with-32-characters";
  const id = "11111111-1111-4111-8111-111111111111";
  const app = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) {
      if (request.headers.has("authorization") || request.headers.has("cookie") || request.headers.has("x-artifacts-fleet-revision"))
        return new Response("Leaked header", { status: 403 });
      if (request.headers.get("upgrade") === "websocket" && server.upgrade(request)) return;
      return new Response(request.body, { headers: { "x-target": request.headers.get("x-artifacts-target-url")! } });
    },
    websocket: { message(ws, message) { ws.send(message); } },
  });
  const router = fleetRouter(token, undefined, (appId, revision) =>
    appId === id && revision === "active" ? app.port : undefined);
  try {
    router.listen(0, "127.0.0.1");
    await once(router, "listening");
    const address = router.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback service");
    const endpoint = `http://127.0.0.1:${address.port}/apps/${id}`;
    const headers = { authorization: `Bearer ${token}`, "x-artifacts-fleet-revision": "active",
      cookie: "private=cookie", "x-artifacts-target-url": "https://example.invalid/stream" };
    expect((await fetch(endpoint)).status).toBe(401);
    expect((await fetch(endpoint, { headers: { ...headers, "x-artifacts-fleet-revision": "stale" } })).status).toBe(503);
    const response = await fetch(endpoint, { headers, method: "POST", body: "forward me" });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-target")).toBe(headers["x-artifacts-target-url"]);
    expect(await response.text()).toBe("forward me");
    // This suite includes DOM globals, which omit Bun's client header option.
    const Client = WebSocket as typeof WebSocket & { new(url: string, options: Bun.WebSocketOptions): WebSocket };
    const socket = new Client(endpoint.replace("http:", "ws:"), { headers });
    try {
      const echo = await new Promise<string>((resolve, reject) => {
        socket.onopen = () => socket.send("echo");
        socket.onmessage = event => resolve(String(event.data));
        socket.onerror = () => reject(new Error("Upgrade failed"));
        socket.onclose = () => reject(new Error("Upgrade closed"));
      });
      expect(echo).toBe("echo");
    } finally { socket.close(); }
  } finally {
    router.close();
    await app.stop(true);
  }
}, 10_000);
