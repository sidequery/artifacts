import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { request as requestTLS } from "node:https";
import { authorized } from "./fleet-workerd";

// One private service binding reaches this loopback listener. The controller
// already selected an app by its owner and deployment, and stripped cookies.
// No caller-controlled URL is ever used as a network destination.
export function fleetRouter(
  token: string,
  operator: URL | undefined,
  lookup: (id: string, revision: string) => number | undefined,
) {
  const appTarget = (incoming: IncomingMessage) => {
    const app = /^\/apps\/([a-f0-9-]{36})$/.exec(incoming.url ?? "")?.[1];
    const revision = incoming.headers["x-artifacts-fleet-revision"];
    const original = incoming.headers["x-artifacts-target-url"];
    if (!app || typeof revision !== "string" || typeof original !== "string" ||
        !/^https?:\/\//.test(original) || !URL.canParse(original)) return;
    const port = lookup(app, revision);
    if (!port) return;
    const headers: OutgoingHttpHeaders = { ...incoming.headers, host: `127.0.0.1:${port}` };
    for (const key of ["authorization", "proxy-authorization", "cookie", "x-artifacts-fleet-revision",
      "x-artifacts-gateway-token", "x-artifacts-app-selection"]) delete headers[key];
    return { hostname: "127.0.0.1", port, path: "/", method: incoming.method, headers };
  };

  function deny(res: ServerResponse, status: number) { res.writeHead(status); res.end(); }
  const router = createServer((incoming, res) => {
    if (!authorized(incoming.headers.authorization, token)) return deny(res, 401);
    const publish = incoming.method === "POST" && incoming.url === "/deploy";
    const app = publish ? undefined : appTarget(incoming);
    if (!app && (!publish || !operator)) return deny(res, 503);
    const outgoing = app ? request(app) : (operator!.protocol === "https:" ? requestTLS : request)(
      new URL("deploy", operator!), {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      },
    );
    outgoing.once("error", () => { if (res.headersSent) res.destroy(); else deny(res, 502); });
    outgoing.once("response", upstream => {
      res.writeHead(upstream.statusCode ?? 502, upstream.headers);
      upstream.on("error", () => res.destroy());
      res.once("close", () => upstream.destroy());
      upstream.pipe(res);
    });
    res.on("close", () => outgoing.destroy());
    incoming.on("error", () => outgoing.destroy());
    incoming.pipe(outgoing);
  });

  // Tunnel the negotiated frames verbatim, including subprotocols and close
  // codes. Forwarding a 101 via fetch would discard the upgraded socket.
  router.on("upgrade", (incoming, client, head) => {
    if (!authorized(incoming.headers.authorization, token)) return void client.destroy();
    const target = appTarget(incoming);
    if (!target || incoming.headers.upgrade?.toLowerCase() !== "websocket") return void client.destroy();
    const outgoing = request(target);
    client.on("error", () => outgoing.destroy());
    client.once("close", () => outgoing.destroy());
    outgoing.once("error", () => client.destroy());
    outgoing.once("response", res => { res.destroy(); client.destroy(); });
    outgoing.once("upgrade", (response, upstream, first) => {
      const lines = ["HTTP/1.1 101 Switching Protocols"];
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        const key = response.rawHeaders[i]!;
        if (key.toLowerCase() !== "set-cookie") lines.push(`${key}: ${response.rawHeaders[i + 1]}`);
      }
      client.write(lines.join("\r\n") + "\r\n\r\n");
      if (first.length) client.write(first);
      if (head.length) upstream.write(head);
      upstream.once("error", () => client.destroy());
      client.once("close", () => upstream.destroy());
      upstream.once("close", () => client.destroy());
      upstream.pipe(client).pipe(upstream);
    });
    outgoing.end();
  });
  return router;
}
