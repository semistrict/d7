import { describe, expect, it } from "vite-plus/test";

import { WispRelay } from "./wispRelay.ts";

function connectPacket(streamId: number, hostname: string, port: number): Uint8Array {
  const host = new TextEncoder().encode(hostname);
  const packet = new Uint8Array(8 + host.byteLength);
  const view = new DataView(packet.buffer);
  packet[0] = 0x01;
  view.setUint32(1, streamId, true);
  packet[5] = 0x01;
  view.setUint16(6, port, true);
  packet.set(host, 8);
  return packet;
}

function startRelay() {
  const sent: number[][] = [];
  const dialed: string[] = [];
  const relay = new WispRelay({
    send: (packet) => sent.push([...packet]),
    connect: ({ hostname, port }) => {
      dialed.push(`${hostname}:${port}`);
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      return { readable, writable, close: async () => {} };
    },
  });
  relay.start();
  return { relay, sent, dialed };
}

describe("WispRelay", () => {
  it("grants credit for new streams as the handshake", () => {
    expect(startRelay().sent).toEqual([[3, 0, 0, 0, 0, 128, 0, 0, 0]]);
  });

  it.each([
    ["an unlisted domain", "example.com", 443],
    ["a listed name inside another domain", "openai.com.example.com", 443],
    ["a domain that only ends like a listed one", "notopenai.com", 443],
    ["an IPv4 address", "127.0.0.1", 443],
    ["an IPv6 address", "[::1]", 443],
    ["plain HTTP on a listed domain", "api.openai.com", 80],
  ])("never dials %s", (_case, hostname, port) => {
    const { relay, sent, dialed } = startRelay();
    relay.receive(connectPacket(7, hostname, port));
    expect(dialed).toEqual([]);
    expect(sent.at(-1)).toEqual([4, 7, 0, 0, 0, 0x48]);
  });

  it("dials a listed domain and refuses to reuse its stream id", () => {
    const { relay, sent, dialed } = startRelay();
    relay.receive(connectPacket(7, "api.openai.com", 443));
    relay.receive(connectPacket(7, "api.openai.com", 443));
    expect(dialed).toEqual(["api.openai.com:443"]);
    expect(sent.at(-1)).toEqual([4, 7, 0, 0, 0, 0x41]);
  });
});
