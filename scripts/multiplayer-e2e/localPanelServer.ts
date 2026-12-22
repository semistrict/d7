// oxlint-disable effecttsgo/node-builtin-import -- a side panel's own server, run by its command with no Effect runtime
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

/** Notes that arrive over a WebSocket, a button that adds one, and how many messages pages sent. */
const PAGE = `<!doctype html><meta charset="utf-8"><ul></ul><output></output>
<button>Add note</button><script>
const socket = new WebSocket("/live");
socket.onopen = () => socket.send("hello");
socket.onmessage = ({ data }) => {
  const { notes, received } = JSON.parse(data);
  document.querySelector("ul").replaceChildren(
    ...notes.map((note) => Object.assign(document.createElement("li"), { textContent: note })));
  document.querySelector("output").textContent = "Messages received: " + received;
};
document.querySelector("button").onclick = () => fetch("/notes", { method: "POST" });
</script>`;

const notes = ["Note 1"];
let received = 0;
const sockets = new Set<NodeStream.Duplex>();

/** One unmasked text frame. The payload stays under the 126 bytes a short frame holds. */
const frame = () => {
  const payload = Buffer.from(JSON.stringify({ notes, received }));
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
};
const broadcast = () => sockets.forEach((socket) => socket.write(frame()));

const TEXT_FRAME = 0x81;

NodeHttp.createServer((request, response) => {
  if (request.method === "POST") {
    notes.push(`Note ${notes.length + 1}`);
    broadcast();
    response.writeHead(204).end();
    return;
  }
  response.writeHead(200, { "content-type": "text/html" }).end(PAGE);
})
  .on("upgrade", (request, socket) => {
    const accept = NodeCrypto.createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on("data", (data: Buffer) => {
      if (data[0] !== TEXT_FRAME) return;
      received += 1;
      broadcast();
    });
    socket.on("error", () => sockets.delete(socket));
    socket.on("close", () => sockets.delete(socket));
    socket.write(frame());
  })
  .listen(Number(process.env.PORT), "127.0.0.1");
