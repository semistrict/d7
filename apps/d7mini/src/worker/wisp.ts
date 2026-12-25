import { connect } from "cloudflare:sockets";

import { isAllowedOrigin } from "./access.ts";
import { WispRelay } from "./wispRelay.ts";

export function handleWisp(request: Request, url: URL): Response {
  if (!isAllowedOrigin(request.headers.get("origin"), url)) {
    return new Response("Forbidden origin", { status: 403 });
  }
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected WebSocket upgrade", { status: 426 });
  }

  const { 0: client, 1: server } = new WebSocketPair();
  server.binaryType = "arraybuffer";
  server.accept();
  const relay = new WispRelay({
    connect,
    send: (packet) => {
      if (server.readyState === WebSocket.OPEN) server.send(packet);
    },
  });
  server.addEventListener("message", ({ data }) => {
    if (data instanceof ArrayBuffer) relay.receive(new Uint8Array(data));
  });
  server.addEventListener("close", () => relay.closeAll());
  server.addEventListener("error", () => relay.closeAll());
  relay.start();
  return new Response(null, { status: 101, webSocket: client });
}
