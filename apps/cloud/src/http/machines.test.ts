import { describe, expect, it, vi } from "vite-plus/test";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- cloudflare:workers is a Workers runtime virtual module unavailable in Node tests
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import { MachineDO } from "../durable-objects/machine-do.ts";
import { ThreadDO } from "../durable-objects/thread-do.ts";
import type { AppEnv } from "../env.ts";
import { handleDockyardThemeAsset, resolvePublicIconAssetPath } from "../lib/dockyard-theme.ts";
import {
  MACHINE_HISTORY_CHUNK_BYTES,
  MACHINE_HISTORY_MAX_THREAD_BYTES,
  pruneThreadHistory,
  totalThreadHistoryChunks,
} from "../lib/machine-history.ts";
import { createDurableObjectState, upgradeSocket } from "../testing/durableObject.ts";
import { sha256Hex } from "../lib/crypto.ts";
import { machineAccount, machineTransport } from "./machines.ts";

const MACHINE_ID = "a".repeat(48);
const MACHINE_ORIGIN = `https://m-${MACHINE_ID}.d7.semistrict.com`;

function createMachineEnv(onFetch: (request: Request) => Response | Promise<Response>): AppEnv {
  return {
    BASE_DOMAIN: "d7.semistrict.com",
    MACHINE_DO: {
      getByName: () => ({
        fetch: (request: Request) => Promise.resolve(onFetch(request)),
      }),
    },
  } as unknown as AppEnv;
}

describe("machineTransport signed asset and upload routes", () => {
  it("allows signed GET/HEAD /api/assets/* without DPoP, strips Cookie, and forwards media headers", async () => {
    const seen: Request[] = [];
    const env = createMachineEnv((req) => {
      seen.push(req);
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Length": "4",
          "Cache-Control": "private, max-age=3600",
          "Accept-Ranges": "bytes",
          ETag: 'W/"img-1"',
        },
      });
    });

    const getUrl = new URL(`${MACHINE_ORIGIN}/api/assets/signed-token/photo.png`);
    const getRes = await machineTransport(
      new Request(getUrl, {
        method: "GET",
        headers: { Cookie: "dockyard7_session=secret", "Sec-Fetch-Mode": "navigate" },
      }),
      env,
      getUrl,
    );
    expect(getRes?.status).toBe(200);
    expect(getRes?.headers.get("content-type")).toBe("image/png");
    expect(getRes?.headers.get("content-length")).toBe("4");
    expect(getRes?.headers.get("accept-ranges")).toBe("bytes");
    expect(getRes?.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(seen[0]?.headers.get("cookie")).toBeNull();
    expect(new Uint8Array(await getRes!.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));

    const headRes = await machineTransport(new Request(getUrl, { method: "HEAD" }), env, getUrl);
    expect(headRes?.status).toBe(200);
    expect((await headRes!.arrayBuffer()).byteLength).toBe(0);
  });

  it("allows signed POST /api/attachments/upload/* without DPoP while still blocking unauthenticated /api/* routes", async () => {
    const env = createMachineEnv(() => new Response(null, { status: 204 }));

    const uploadUrl = new URL(`${MACHINE_ORIGIN}/api/attachments/upload/payload.sig`);
    const uploadRes = await machineTransport(
      new Request(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: new Uint8Array([1, 2, 3]),
      }),
      env,
      uploadUrl,
    );
    expect(uploadRes?.status).toBe(204);

    const protectedUrl = new URL(`${MACHINE_ORIGIN}/api/threads`);
    const protectedRes = await machineTransport(new Request(protectedUrl), env, protectedUrl);
    expect(protectedRes?.status).toBe(403);
  });

  it("only accepts upstream CSP on signed assets when it remains sandboxed", async () => {
    const htmlUrl = new URL(`${MACHINE_ORIGIN}/api/assets/token/render.html`);
    const safeEnv = createMachineEnv(
      () =>
        new Response("<h1>ok</h1>", {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "sandbox allow-scripts allow-forms",
          },
        }),
    );
    const safeRes = await machineTransport(new Request(htmlUrl), safeEnv, htmlUrl);
    expect(safeRes?.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts allow-forms",
    );

    const unsafeEnv = createMachineEnv(
      () =>
        new Response("<h1>nope</h1>", {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "default-src *",
          },
        }),
    );
    const unsafeRes = await machineTransport(new Request(htmlUrl), unsafeEnv, htmlUrl);
    expect(unsafeRes?.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });
});

describe("dockyard web app icons", () => {
  it("delegates raster icon paths to static PNG assets and lists PNG icons in the manifest", async () => {
    for (const path of [
      "/apple-touch-icon.png",
      "/icon-192x192.png",
      "/icon-512x512.png",
      "/favicon-32x32.png",
      "/favicon.ico",
    ]) {
      expect(handleDockyardThemeAsset(new Request(`https://d7.semistrict.com${path}`))).toBeNull();
      expect(resolvePublicIconAssetPath(path)).toBe(path);
    }
    expect(resolvePublicIconAssetPath("/apple-touch-icon-precomposed.png")).toBe(
      "/apple-touch-icon.png",
    );

    const manifestRes = handleDockyardThemeAsset(
      new Request("https://d7.semistrict.com/manifest.webmanifest"),
    );
    expect(manifestRes?.status).toBe(200);
    const manifest = (await manifestRes!.json()) as {
      icons: Array<{ src: string; type: string; sizes: string }>;
    };
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: "/icon-192x192.png", type: "image/png", sizes: "192x192" }),
        expect.objectContaining({ src: "/icon-512x512.png", type: "image/png", sizes: "512x512" }),
      ]),
    );
  });
});

describe("machine history storage budget and recovery", () => {
  it("prunes oldest thread history blobs first while preserving shell and revisions", () => {
    const state = createDurableObjectState();
    const machine = new MachineDO(state, {} as AppEnv);
    machine.enroll("gh:1");
    state.storage.sql.exec("UPDATE machine SET environmentId='env-1', label='Mac'");

    const shellBuf = new TextEncoder().encode(
      JSON.stringify({ projects: [], threads: [], archivedThreads: [] }),
    ).buffer;
    expect(machine.save("env-1", "shell", "1", shellBuf)).toBe(true);
    expect(
      machine.save("env-1", "thread:old", "2026-01-01T00:00:00.000Z", new ArrayBuffer(1000)),
    ).toBe(true);
    expect(
      machine.save("env-1", "thread:mid", "2026-06-01T00:00:00.000Z", new ArrayBuffer(1000)),
    ).toBe(true);
    expect(
      machine.save("env-1", "thread:new", "2026-12-28T00:00:00.000Z", new ArrayBuffer(1000)),
    ).toBe(true);

    const first = pruneThreadHistory(state.storage.sql, {
      targetChunks: 1,
      maxDeleteChunks: 1,
    });
    expect(first).toEqual({ deletedChunks: 1, remainingChunks: 2, moreToPrune: true });
    expect(machine.history("gh:1", "thread:old")).toBeNull();
    expect(machine.history("gh:1", "thread:mid")).not.toBeNull();
    expect(machine.history("gh:1", "thread:new")).not.toBeNull();
    expect(machine.history("gh:1", "shell")).not.toBeNull();
    // Revisions stay intact so older servers do not re-upload evicted threads.
    expect(machine.revisions("env-1")).toEqual({
      shell: "1",
      "thread:old": "2026-01-01T00:00:00.000Z",
      "thread:mid": "2026-06-01T00:00:00.000Z",
      "thread:new": "2026-12-28T00:00:00.000Z",
    });

    const second = pruneThreadHistory(state.storage.sql, {
      targetChunks: 1,
      maxDeleteChunks: 4,
    });
    expect(second).toEqual({ deletedChunks: 1, remainingChunks: 1, moreToPrune: false });
    expect(machine.history("gh:1", "thread:mid")).toBeNull();
    expect(machine.history("gh:1", "thread:new")).not.toBeNull();
    expect(totalThreadHistoryChunks(state.storage.sql)).toBe(1);
  });

  it("bounds chunk deletion for multi-chunk threads and hides partially evicted bodies", () => {
    const state = createDurableObjectState();
    const machine = new MachineDO(state, {} as AppEnv);
    machine.enroll("gh:1");
    state.storage.sql.exec("UPDATE machine SET environmentId='env-1', label='Mac'");

    // Three 512 KiB chunks for one thread.
    const multiChunk = new ArrayBuffer(MACHINE_HISTORY_CHUNK_BYTES * 2 + 128);
    expect(machine.save("env-1", "thread:huge", "2026-01-01T00:00:00.000Z", multiChunk)).toBe(true);
    expect(totalThreadHistoryChunks(state.storage.sql)).toBe(3);

    const partial = pruneThreadHistory(state.storage.sql, {
      targetChunks: 0,
      maxDeleteChunks: 1,
    });
    expect(partial).toEqual({ deletedChunks: 1, remainingChunks: 2, moreToPrune: true });
    // Chunk 0 was removed first so history() never returns truncated JSON while draining.
    expect(machine.history("gh:1", "thread:huge")).toBeNull();

    const finish = pruneThreadHistory(state.storage.sql, {
      targetChunks: 0,
      maxDeleteChunks: 10,
    });
    expect(finish).toEqual({ deletedChunks: 2, remainingChunks: 0, moreToPrune: false });
    expect(totalThreadHistoryChunks(state.storage.sql)).toBe(0);
  });

  it("records revisions without storing oversized thread snapshots", () => {
    const state = createDurableObjectState();
    const machine = new MachineDO(state, {} as AppEnv);
    machine.enroll("gh:1");
    state.storage.sql.exec("UPDATE machine SET environmentId='env-1', label='Mac'");

    expect(
      machine.save("env-1", "thread:big", "2026-12-01T00:00:00.000Z", new ArrayBuffer(1024)),
    ).toBe(true);
    expect(machine.history("gh:1", "thread:big")).not.toBeNull();

    // Passing an empty buffer (or > max cap) evicts stale body and still advances revision.
    expect(
      machine.save("env-1", "thread:big", "2026-12-28T00:00:00.000Z", new ArrayBuffer(0)),
    ).toBe(true);
    expect(machine.history("gh:1", "thread:big")).toBeNull();
    expect(machine.revisions("env-1")).toEqual({
      "thread:big": "2026-12-28T00:00:00.000Z",
    });
  });

  it("drops oversized thread PUT bodies at the HTTP boundary while still recording revision", async () => {
    const calls: Array<{ name: string; revision: string; byteLength: number }> = [];
    const env = {
      BASE_DOMAIN: "d7.semistrict.com",
      MACHINE_DO: {
        getByName: () => ({
          save: (_envId: string, name: string, revision: string, body: ArrayBuffer) => {
            calls.push({ name, revision, byteLength: body.byteLength });
            return true;
          },
        }),
      },
    } as unknown as AppEnv;

    const url = new URL(
      "https://d7.semistrict.com/_d7/host?id=env-1&name=thread%3Abig&revision=2026-12-28T00%3A00%3A00.000Z",
    );
    const res = await machineTransport(
      new Request(url, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${"a".repeat(43)}`,
          "Content-Length": String(MACHINE_HISTORY_MAX_THREAD_BYTES + 1),
        },
        body: "ignored",
      }),
      env,
      url,
    );
    expect(res?.status).toBe(200);
    expect(calls).toEqual([
      { name: "thread:big", revision: "2026-12-28T00:00:00.000Z", byteLength: 0 },
    ]);
  });

  it("recovers in MachineDO constructor when migrations hit Exceeded the maximum database size", () => {
    const state = createDurableObjectState();
    const rawSql = state.storage.sql;
    rawSql.exec(
      "CREATE TABLE IF NOT EXISTS _dockyard_migrations (id TEXT PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)",
    );
    rawSql.exec(
      "CREATE TABLE IF NOT EXISTS machine (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, environmentId TEXT, label TEXT)",
    );
    rawSql.exec(
      "CREATE TABLE IF NOT EXISTS history (name TEXT, part INTEGER, content BLOB, PRIMARY KEY(name,part))",
    );
    rawSql.exec(
      "CREATE TABLE IF NOT EXISTS revisions (name TEXT PRIMARY KEY, revision TEXT NOT NULL)",
    );
    rawSql.exec("INSERT INTO machine VALUES(1, 'gh:1', 'env-1', 'Mac')");
    rawSql.exec("INSERT INTO history VALUES('thread:stale', 0, ?)", new ArrayBuffer(2048));
    rawSql.exec("INSERT INTO revisions VALUES('thread:stale', '2026-01-01T00:00:00.000Z')");

    const originalExec = rawSql.exec.bind(rawSql);
    let simulatedFull = true;
    rawSql.exec = ((query: string, ...bindings: unknown[]) => {
      if (simulatedFull && /CREATE TABLE IF NOT EXISTS machine_status_seq/i.test(query)) {
        throw new Error("Exceeded the maximum database size.");
      }
      if (/DELETE FROM history/i.test(query)) {
        simulatedFull = false;
      }
      return originalExec(query, ...bindings);
    }) as SqlStorage["exec"];

    const machine = new MachineDO(state, {} as AppEnv);
    expect(machine.describe("gh:1")?.environmentId).toBe("env-1");
    expect(machine.history("gh:1", "thread:stale")).toBeNull();
    expect(machine.revisions("env-1")).toEqual({ "thread:stale": "2026-01-01T00:00:00.000Z" });
  });
});

describe("machine lastSeenAt tracking", () => {
  it("records lastSeenAt on connect, throttled ping, and disconnect, and exposes it via /api/dockyard/machines", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-29T10:00:00.000Z"));
      const state = createDurableObjectState();
      const machine = new MachineDO(state, {} as AppEnv);
      machine.enroll("gh:1");

      // Enrolled but never connected -> null lastSeenAt.
      expect(machine.describe("gh:1")).toMatchObject({
        online: false,
        lastSeenAt: null,
      });

      // Host connects -> sets lastSeenAt.
      const hostSocket = await upgradeSocket(() =>
        machine.fetch(new Request("https://host.internal/?id=env-1&label=Office%20Mac")),
      );
      expect(machine.describe("gh:1")).toMatchObject({
        online: true,
        lastSeenAt: "2026-12-29T10:00:00.000Z",
      });

      // Ping 1 minute later is throttled for SQLite writes, while online describe returns now.
      vi.setSystemTime(new Date("2026-12-29T10:01:00.000Z"));
      machine.webSocketMessage(hostSocket as unknown as WebSocket, JSON.stringify(["ping", ""]));
      expect(machine.describe("gh:1")?.lastSeenAt).toBe("2026-12-29T10:01:00.000Z");
      expect(
        state.storage.sql
          .exec<{ at: string }>("SELECT at FROM machine_last_seen WHERE id = 1")
          .toArray()[0]?.at,
      ).toBe("2026-12-29T10:00:00.000Z");

      // Ping 6 minutes later updates persisted lastSeenAt.
      vi.setSystemTime(new Date("2026-12-29T10:06:00.000Z"));
      machine.webSocketMessage(hostSocket as unknown as WebSocket, JSON.stringify(["ping", ""]));
      expect(
        state.storage.sql
          .exec<{ at: string }>("SELECT at FROM machine_last_seen WHERE id = 1")
          .toArray()[0]?.at,
      ).toBe("2026-12-29T10:06:00.000Z");

      // Host disconnects -> immediately persists disconnect time.
      vi.setSystemTime(new Date("2026-12-29T10:08:30.000Z"));
      hostSocket.close(1000, "bye");
      machine.webSocketClose(hostSocket as unknown as WebSocket);

      // Later query while offline reports the disconnect timestamp.
      vi.setSystemTime(new Date("2026-12-29T10:20:00.000Z"));
      expect(machine.describe("gh:1")).toMatchObject({
        online: false,
        lastSeenAt: "2026-12-29T10:08:30.000Z",
      });

      const env = {
        BASE_DOMAIN: "d7.semistrict.com",
        USER_PROFILE_DO: {
          getByName: () => ({
            machineList: async () => [{ id: MACHINE_ID, linked_at: "2026-12-20T00:00:00.000Z" }],
          }),
        },
        MACHINE_DO: {
          getByName: () => machine,
        },
      } as unknown as AppEnv;

      const res = await machineAccount(
        new Request("https://semistrict.d7.semistrict.com/api/dockyard/machines", {
          method: "POST",
          headers: {
            "X-D7-Account": "gh:1",
            Origin: "https://semistrict.d7.semistrict.com",
          },
        }),
        env,
        "gh:1",
      );
      expect(res?.status).toBe(200);
      const rows = (await res!.json()) as Array<{
        id: string;
        online: boolean;
        lastSeenAt: string | null;
      }>;
      expect(rows).toEqual([
        expect.objectContaining({
          id: MACHINE_ID,
          online: false,
          lastSeenAt: "2026-12-29T10:08:30.000Z",
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("D7 Cloud peer discovery and proxy (/_d7/peers)", () => {
  it("lists same-account peers excluding self and cloud machines, tracks peerAccess, and proxies peer-http", async () => {
    const callerKey = "A".repeat(43);
    const targetKey = "B".repeat(43);
    const otherKey = "C".repeat(43);
    const callerMachineId = (await sha256Hex(callerKey)).slice(0, 48);
    const targetMachineId = (await sha256Hex(targetKey)).slice(0, 48);
    const otherMachineId = (await sha256Hex(otherKey)).slice(0, 48);
    const cloudMachineId = `cloud-${"f".repeat(42)}`;

    const envStub = { BASE_DOMAIN: "d7.semistrict.com" } as unknown as AppEnv;
    const callerDo = new MachineDO(createDurableObjectState(), envStub);
    const targetDo = new MachineDO(createDurableObjectState(), envStub);
    const otherDo = new MachineDO(createDurableObjectState(), envStub);
    callerDo.enroll("gh:1");
    targetDo.enroll("gh:1");
    otherDo.enroll("gh:2");

    await upgradeSocket(() =>
      callerDo.fetch(
        new Request("https://host.internal/?id=env-laptop&label=Laptop&peerAccess=full-access", {
          headers: { Upgrade: "websocket" },
        }),
      ),
    );

    const targetSocket = await upgradeSocket(() =>
      targetDo.fetch(
        new Request("https://host.internal/?id=env-box&label=Build%20Box&peerAccess=auto", {
          headers: { Upgrade: "websocket" },
        }),
      ),
    );

    await upgradeSocket(() =>
      otherDo.fetch(
        new Request("https://host.internal/?id=env-other&label=Other%20User", {
          headers: { Upgrade: "websocket" },
        }),
      ),
    );

    const machinesById = new Map<string, MachineDO>([
      [callerMachineId, callerDo],
      [targetMachineId, targetDo],
      [otherMachineId, otherDo],
    ]);

    const env = {
      BASE_DOMAIN: "d7.semistrict.com",
      USER_PROFILE_DO: {
        getByName: (owner: string) => ({
          machineList: async () =>
            owner === "gh:1"
              ? [
                  { id: callerMachineId, linked_at: "2026-12-20T00:00:00.000Z" },
                  { id: targetMachineId, linked_at: "2026-12-21T00:00:00.000Z" },
                  { id: cloudMachineId, linked_at: "2026-12-22T00:00:00.000Z" },
                ]
              : [{ id: otherMachineId, linked_at: "2026-12-20T00:00:00.000Z" }],
        }),
      },
      MACHINE_DO: {
        getByName: (id: string) => {
          const found = machinesById.get(id);
          if (!found) throw new Error(`unexpected machine ${id}`);
          return found;
        },
      },
    } as unknown as AppEnv;

    // 1. Discover peers as Laptop: sees Build Box with access=auto, excludes self and cloud DO.
    const listUrl = new URL("https://d7.semistrict.com/_d7/peers");
    const listRes = await machineTransport(
      new Request(listUrl, {
        method: "GET",
        headers: {
          Authorization: `D7-Machine ${callerKey}`,
          "X-D7-Environment-Id": "env-laptop",
        },
      }),
      env,
      listUrl,
    );
    expect(listRes?.status).toBe(200);
    const listed = (await listRes!.json()) as {
      peers: Array<{ environmentId: string; label: string; online: boolean; access: string }>;
    };
    expect(listed.peers).toEqual([
      expect.objectContaining({
        environmentId: "env-box",
        label: "Build Box",
        online: true,
        access: "auto",
      }),
    ]);

    // 2. Peer-access live update from target host updates discovery immediately.
    await targetDo.webSocketMessage(
      targetSocket as unknown as WebSocket,
      JSON.stringify(["peer-access", "", "read-only"]),
    );
    expect(targetDo.describe("gh:1")?.peerAccess).toBe("read-only");

    // 3. Cross-account isolation: gh:1 cannot proxy to gh:2's env-other.
    const crossUrl = new URL(
      "https://d7.semistrict.com/_d7/peers/env-other/.well-known/t3/environment",
    );
    const crossRes = await machineTransport(
      new Request(crossUrl, {
        method: "GET",
        headers: {
          Authorization: `D7-Machine ${callerKey}`,
          "X-D7-Environment-Id": "env-laptop",
        },
      }),
      env,
      crossUrl,
    );
    expect(crossRes?.status).toBe(404);

    // 4. Self-call rejection.
    const selfUrl = new URL(
      "https://d7.semistrict.com/_d7/peers/env-laptop/.well-known/t3/environment",
    );
    const selfRes = await machineTransport(
      new Request(selfUrl, {
        method: "GET",
        headers: {
          Authorization: `D7-Machine ${callerKey}`,
          "X-D7-Environment-Id": "env-laptop",
        },
      }),
      env,
      selfUrl,
    );
    expect(selfRes?.status).toBe(400);

    // 5. Same-account peer-http proxy forwards over target's host WS and returns response.
    const seenPeerCalls: Array<{ op: string; payload: Record<string, unknown> }> = [];
    const originalSend = targetSocket.send.bind(targetSocket);
    targetSocket.send = (data: string | ArrayBuffer) => {
      originalSend(data);
      const raw = typeof data === "string" ? data : new TextDecoder().decode(data);
      const [op, id, payload] = JSON.parse(raw) as [string, string, Record<string, unknown>];
      if (op === "peer-http") {
        seenPeerCalls.push({ op, payload });
        queueMicrotask(() => {
          void targetDo.webSocketMessage(
            targetSocket as unknown as WebSocket,
            JSON.stringify([
              "reply",
              id,
              JSON.stringify({
                status: 200,
                headers: { "content-type": "application/json", "mcp-session-id": "sess-1" },
                body: btoa(JSON.stringify({ ok: true })),
              }),
            ]),
          );
        });
      }
    };

    const proxyUrl = new URL("https://d7.semistrict.com/_d7/peers/env-box/mcp");
    const proxyRes = await machineTransport(
      new Request(proxyUrl, {
        method: "POST",
        headers: {
          Authorization: `D7-Machine ${callerKey}`,
          "X-D7-Environment-Id": "env-laptop",
          "Content-Type": "application/json",
          "T3-Mode-Limit": "auto/default",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
      env,
      proxyUrl,
    );
    expect(proxyRes?.status).toBe(200);
    expect(proxyRes?.headers.get("mcp-session-id")).toBe("sess-1");
    expect(await proxyRes!.json()).toEqual({ ok: true });
    expect(seenPeerCalls).toHaveLength(1);
    expect(seenPeerCalls[0]?.payload).toMatchObject({
      method: "POST",
      path: "/mcp",
      callerEnvironmentId: "env-laptop",
      callerLabel: "Laptop",
    });
  });

  it("streams handoff uploads above 32 MiB in bounded 512 KiB chunks and rejects > 64 MiB with 413", async () => {
    const targetDo = new MachineDO(createDurableObjectState(), {
      BASE_DOMAIN: "d7.semistrict.com",
    } as unknown as AppEnv);
    targetDo.enroll("gh:1");
    const targetSocket = await upgradeSocket(() =>
      targetDo.fetch(
        new Request("https://host.internal/?id=env-box&label=Box&peerAccess=full-access", {
          headers: { Upgrade: "websocket" },
        }),
      ),
    );

    const chunksById = new Map<string, Array<number>>();
    let totalBytesReceived = 0;
    let maxChunkBytes = 0;
    const originalSend = targetSocket.send.bind(targetSocket);
    targetSocket.send = (data: string | ArrayBuffer) => {
      originalSend(data);
      const raw = typeof data === "string" ? data : new TextDecoder().decode(data);
      const [op, id, payload] = JSON.parse(raw) as [string, string, unknown];
      if (op === "peer-http-start") {
        chunksById.set(id, []);
      } else if (op === "peer-http-chunk" && typeof payload === "string") {
        const bytes = Buffer.from(payload, "base64").byteLength;
        chunksById.get(id)?.push(bytes);
        totalBytesReceived += bytes;
        maxChunkBytes = Math.max(maxChunkBytes, bytes);
      } else if (op === "peer-http-end") {
        queueMicrotask(() => {
          void targetDo.webSocketMessage(
            targetSocket as unknown as WebSocket,
            JSON.stringify([
              "reply",
              id,
              JSON.stringify({
                status: 200,
                headers: { "content-type": "application/json" },
                body: btoa(JSON.stringify({ received: totalBytesReceived })),
              }),
            ]),
          );
        });
      }
    };

    // 34 MiB exceeds the old 32 MiB cap while staying well within HandoffGit's 50 MiB budget.
    const bundleBytes = 34 * 1024 * 1024;
    const oneMiB = new Uint8Array(1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= bundleBytes) {
          controller.close();
          return;
        }
        sent += oneMiB.byteLength;
        controller.enqueue(oneMiB);
      },
    });
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-D7-Owner-User-Id": "gh:1",
        "X-D7-Peer-Environment-Id": "env-laptop",
        "X-D7-Peer-Label": "Laptop",
      },
      body: stream,
      duplex: "half",
    };
    const res = await targetDo.fetch(
      new Request("https://peer.internal/api/attachments/upload/bundle-1", init),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: bundleBytes });
    expect(maxChunkBytes).toBeLessThanOrEqual(512 * 1024);
    expect(totalBytesReceived).toBe(bundleBytes);

    // Declared Content-Length above 64 MiB is rejected immediately with 413.
    const tooLarge = await targetDo.fetch(
      new Request("https://peer.internal/api/attachments/upload/bundle-2", {
        method: "POST",
        headers: {
          "Content-Length": String(65 * 1024 * 1024),
          "X-D7-Owner-User-Id": "gh:1",
          "X-D7-Peer-Environment-Id": "env-laptop",
          "X-D7-Peer-Label": "Laptop",
        },
      }),
    );
    expect(tooLarge.status).toBe(413);
  });

  it("closes both ends of a linked-thread stream when a slow reader exceeds the 2 MiB queue budget", async () => {
    const targetDo = new MachineDO(createDurableObjectState(), {
      BASE_DOMAIN: "d7.semistrict.com",
    } as unknown as AppEnv);
    targetDo.enroll("gh:1");
    const targetSocket = await upgradeSocket(() =>
      targetDo.fetch(
        new Request("https://host.internal/?id=env-box&label=Box&peerAccess=full-access", {
          headers: { Upgrade: "websocket" },
        }),
      ),
    );

    let openedStreamId = "";
    const closedStreamIds: Array<string> = [];
    const originalSend = targetSocket.send.bind(targetSocket);
    targetSocket.send = (data: string | ArrayBuffer) => {
      originalSend(data);
      const raw = typeof data === "string" ? data : new TextDecoder().decode(data);
      const [op, id] = JSON.parse(raw) as [string, string];
      if (op === "peer-stream-open") {
        openedStreamId = id;
        queueMicrotask(() => {
          void targetDo.webSocketMessage(
            targetSocket as unknown as WebSocket,
            JSON.stringify([
              "peer-stream-head",
              id,
              JSON.stringify({ status: 200, headers: { "content-type": "text/event-stream" } }),
            ]),
          );
        });
      } else if (op === "peer-stream-close") {
        closedStreamIds.push(id);
      }
    };

    const res = await targetDo.fetch(
      new Request("https://peer.internal/api/links/thread/stream?thread=t-1", {
        method: "GET",
        headers: {
          "X-D7-Owner-User-Id": "gh:1",
          "X-D7-Peer-Environment-Id": "env-laptop",
          "X-D7-Peer-Label": "Laptop",
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(openedStreamId).not.toBe("");

    // Push 5 × 512 KiB chunks without reading so the 2 MiB budget trips.
    const chunk512k = Buffer.alloc(512 * 1024, 0x61).toString("base64");
    for (let i = 0; i < 5; i++) {
      await targetDo.webSocketMessage(
        targetSocket as unknown as WebSocket,
        JSON.stringify(["peer-stream-chunk", openedStreamId, chunk512k]),
      );
    }
    expect(closedStreamIds).toContain(openedStreamId);
    const reader = res.body!.getReader();
    await expect(
      (async () => {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
        }
      })(),
    ).rejects.toThrow(/backpressure/);
  });

  it("allows long-running /mcp calls past 65s and forwards peer-http-cancel on caller abort", async () => {
    vi.useFakeTimers();
    try {
      const targetDo = new MachineDO(createDurableObjectState(), {
        BASE_DOMAIN: "d7.semistrict.com",
      } as unknown as AppEnv);
      targetDo.enroll("gh:1");
      const targetSocket = await upgradeSocket(() =>
        targetDo.fetch(
          new Request("https://host.internal/?id=env-box&label=Box&peerAccess=full-access", {
            headers: { Upgrade: "websocket" },
          }),
        ),
      );

      const seenIds: Array<{ op: string; id: string; timeoutMs?: number }> = [];
      const cancelledIds: Array<string> = [];
      const originalSend = targetSocket.send.bind(targetSocket);
      targetSocket.send = (data: string | ArrayBuffer) => {
        originalSend(data);
        const raw = typeof data === "string" ? data : new TextDecoder().decode(data);
        const [op, id, payload] = JSON.parse(raw) as [string, string, { timeoutMs?: number }];
        if (op === "peer-http") {
          seenIds.push({ op, id, ...(payload?.timeoutMs ? { timeoutMs: payload.timeoutMs } : {}) });
        } else if (op === "peer-http-cancel") {
          cancelledIds.push(id);
        }
      };

      // 1. Long-running /mcp call survives past 65s (120s) and returns its result cleanly.
      const longCall = targetDo.fetch(
        new Request("https://peer.internal/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-D7-Owner-User-Id": "gh:1",
            "X-D7-Peer-Environment-Id": "env-laptop",
            "X-D7-Peer-Label": "Laptop",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
        }),
      );
      await vi.advanceTimersByTimeAsync(120_000);
      expect(seenIds).toHaveLength(1);
      expect(seenIds[0]?.timeoutMs).toBe(300_000);
      await targetDo.webSocketMessage(
        targetSocket as unknown as WebSocket,
        JSON.stringify([
          "reply",
          seenIds[0]!.id,
          JSON.stringify({
            status: 200,
            headers: { "content-type": "application/json" },
            body: btoa(JSON.stringify({ result: "done-after-120s" })),
          }),
        ]),
      );
      const longRes = await longCall;
      expect(longRes.status).toBe(200);
      expect(await longRes.json()).toEqual({ result: "done-after-120s" });

      // 2. Caller disconnect aborts in-flight call and notifies host with peer-http-cancel.
      const abortController = new AbortController();
      const abortedCall = targetDo.fetch(
        new Request("https://peer.internal/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-D7-Owner-User-Id": "gh:1",
            "X-D7-Peer-Environment-Id": "env-laptop",
            "X-D7-Peer-Label": "Laptop",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" }),
          signal: abortController.signal,
        }),
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(seenIds).toHaveLength(2);
      abortController.abort();
      const abortedRes = await abortedCall;
      expect(abortedRes.status).toBe(499);
      expect(cancelledIds).toContain(seenIds[1]!.id);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("D7 Cloud automatic environment registration and relay directory", () => {
  it("records environmentId, label, and machineId at enrollment and notifies orgs when the host connects", async () => {
    const key = "D".repeat(43);
    const enrolledMachineId = (await sha256Hex(key)).slice(0, 48);
    const machineRows: Array<{ id: string; linked_at: string }> = [];
    const timeline: Array<string> = [];
    const orgEvents: Array<{
      owner: string;
      machineId: string;
      online: boolean;
      details?: Record<string, unknown> | undefined;
    }> = [];

    const env = {
      BASE_DOMAIN: "d7.semistrict.com",
      SESSION_SECRET: "test-secret-0123456789abcdef0123456789",
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [...machineRows],
          addMachine: async (id: string) => {
            timeline.push(`addMachine:${id}`);
            if (!machineRows.some((row) => row.id === id)) {
              machineRows.push({ id, linked_at: "2026-12-30T00:00:00.000Z" });
            }
            return true;
          },
          removeMachine: async () => {},
          listCachedOrgs: async () => [{ orgId: "org_1", isPersonal: false }],
        }),
      },
      ORG_DO: {
        getByName: () => ({
          handleMachineConnectivityChanged: async (
            owner: string,
            machineId: string,
            online: boolean,
            details?: Record<string, unknown>,
          ) => {
            timeline.push(`orgNotify:${machineId}:${online}`);
            orgEvents.push({ owner, machineId, online, details });
          },
        }),
      },
      MACHINE_DO: {
        getByName: () => ({
          linked: (envId: string, challenge?: string) => machineDo.linked(envId, challenge),
          linkedOwner: (envId: string, challenge?: string) =>
            machineDo.linkedOwner(envId, challenge),
          enroll: (
            owner: string,
            options?: {
              readonly environmentId?: string | null | undefined;
              readonly label?: string | null | undefined;
              readonly machineId?: string | null | undefined;
            },
          ) => machineDo.enroll(owner, options),
          announceEnrolled: (owner: string, machineId?: string | null) =>
            machineDo.announceEnrolled(owner, machineId),
          resume: (owner: string, challenge: string) => machineDo.resume(owner, challenge),
          describe: (owner: string) => machineDo.describe(owner),
          revoke: (owner: string) => machineDo.revoke(owner),
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            machineDo.fetch(input instanceof Request ? input : new Request(input, init)),
        }),
      },
    } as unknown as AppEnv;

    const doState = createDurableObjectState();
    // Simulate production Cloudflare Workers where ctx.id.name is not populated.
    (doState as { id?: { name?: string } }).id = {};
    const machineDo = new MachineDO(doState, env);

    // 1. Local server starts device linking via POST /_d7/host.
    const hostPostUrl = new URL(
      "https://d7.semistrict.com/_d7/host?id=env-linux-box&label=Linux%20Box",
    );
    const hostPostRes = await machineTransport(
      new Request(hostPostUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
      }),
      env,
      hostPostUrl,
    );
    expect(hostPostRes?.status).toBe(200);
    const { token } = (await hostPostRes!.json()) as { token: string };

    // 2. Account approves linking via POST /api/dockyard/machines?action=approve.
    const approveRes = await machineAccount(
      new Request("https://d7.semistrict.com/api/dockyard/machines?action=approve", {
        method: "POST",
        headers: {
          "X-D7-Account": "gh:1",
          Origin: "https://d7.semistrict.com",
        },
        body: token,
      }),
      env,
      "gh:1",
    );
    expect(approveRes?.status).toBe(200);

    // Machine immediately has environmentId and label even before its WS connects.
    expect(machineDo.describe("gh:1")).toMatchObject({
      environmentId: "env-linux-box",
      label: "Linux Box",
      online: false,
    });
    // Initial org announcement must happen strictly AFTER profile.addMachine succeeds.
    expect(timeline.indexOf(`addMachine:${enrolledMachineId}`)).toBeGreaterThanOrEqual(0);
    expect(timeline.indexOf(`orgNotify:${enrolledMachineId}:false`)).toBeGreaterThan(
      timeline.indexOf(`addMachine:${enrolledMachineId}`),
    );
    expect(orgEvents).toContainEqual(
      expect.objectContaining({
        owner: "gh:1",
        machineId: enrolledMachineId,
        online: false,
        details: expect.objectContaining({
          environmentId: "env-linux-box",
          label: "Linux Box",
          kind: "host",
        }),
      }),
    );

    // 3. Host WebSocket upgrade passes X-D7-Machine-Id and pushes online status to OrgDO.
    const wsUrl = new URL("https://d7.semistrict.com/_d7/host?id=env-linux-box&label=Linux%20Box");
    await upgradeSocket(() =>
      machineTransport(
        new Request(wsUrl, {
          headers: {
            Authorization: `Bearer ${key}`,
            Upgrade: "websocket",
          },
        }),
        env,
        wsUrl,
      ).then((res) => res!),
    );
    expect(machineDo.describe("gh:1")).toMatchObject({
      environmentId: "env-linux-box",
      label: "Linux Box",
      online: true,
    });
    expect(orgEvents).toContainEqual(
      expect.objectContaining({
        owner: "gh:1",
        machineId: enrolledMachineId,
        online: true,
        details: expect.objectContaining({
          environmentId: "env-linux-box",
          label: "Linux Box",
          kind: "host",
        }),
      }),
    );
  });

  it("deduplicates /v1/environments by environmentId preferring online machines and normalizes empty labels", async () => {
    const callerKey = "E".repeat(43);
    const callerMachineId = (await sha256Hex(callerKey)).slice(0, 48);
    const onlineDupId = "1".repeat(48);
    const offlineDupId = "2".repeat(48);
    const unlabeledId = "3".repeat(48);

    const descriptions = new Map<
      string,
      {
        readonly environmentId: string;
        readonly label: string | null;
        readonly online: boolean;
        readonly lastSeenAt: string | null;
      }
    >([
      [
        callerMachineId,
        {
          environmentId: "env-macbook",
          label: "MacBook",
          online: true,
          lastSeenAt: "2026-12-30T10:00:00.000Z",
        },
      ],
      [
        onlineDupId,
        {
          environmentId: "env-linux",
          label: "Linux Server",
          online: true,
          lastSeenAt: "2026-12-30T10:05:00.000Z",
        },
      ],
      [
        offlineDupId,
        {
          environmentId: "env-linux",
          label: "Linux Server (stale)",
          online: false,
          lastSeenAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      [
        unlabeledId,
        {
          environmentId: "env-headless",
          label: "   ",
          online: false,
          lastSeenAt: null,
        },
      ],
    ]);

    const env = {
      BASE_DOMAIN: "d7.semistrict.com",
      SESSION_SECRET: "test-secret-0123456789abcdef0123456789",
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [
            { id: callerMachineId, linked_at: "2026-12-25T00:00:00.000Z" },
            // Place the online duplicate BEFORE the stale offline duplicate to ensure
            // /v1/environments does not overwrite the online endpoint with the offline one.
            { id: onlineDupId, linked_at: "2026-12-26T00:00:00.000Z" },
            { id: offlineDupId, linked_at: "2026-12-27T00:00:00.000Z" },
            { id: unlabeledId, linked_at: "2026-12-28T00:00:00.000Z" },
          ],
          addMachine: async () => true,
          useRelayProof: async () => true,
        }),
      },
      MACHINE_DO: {
        getByName: (id: string) => ({
          linkedOwner: async () => (id === callerMachineId ? "usr_alice" : null),
          describe: async () => descriptions.get(id) ?? null,
        }),
      },
    } as unknown as AppEnv;

    const sessionReq = new Request("https://d7.semistrict.com/api/dockyard/desktop-relay-session", {
      method: "POST",
      headers: {
        Authorization: `D7-Machine ${callerKey}`,
        "X-D7-Environment-Id": "env-macbook",
      },
    });
    const sessionRes = await machineTransport(sessionReq, env, new URL(sessionReq.url));
    expect(sessionRes?.status).toBe(200);
    const { token } = (await sessionRes!.json()) as { token: string };

    const listReq = new Request("https://d7.semistrict.com/v1/environments", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    const listRes = await machineTransport(listReq, env, new URL(listReq.url));
    expect(listRes?.status).toBe(200);
    const listed = (await listRes!.json()) as {
      environments: Array<{
        id: string;
        environmentId: string;
        label: string;
        online: boolean;
        endpoint: { httpBaseUrl: string };
      }>;
    };

    expect(listed.environments).toHaveLength(3);
    const linux = listed.environments.find((item) => item.environmentId === "env-linux");
    expect(linux).toMatchObject({
      id: onlineDupId,
      label: "Linux Server",
      online: true,
      endpoint: { httpBaseUrl: `https://m-${onlineDupId}.d7.semistrict.com` },
    });
    const headless = listed.environments.find((item) => item.environmentId === "env-headless");
    expect(headless?.label).toBe("env-headless");
  });

  it("uses deterministic linkedAt + id ordering across /v1/environments and /status when two links are both online", async () => {
    const callerKey = "F".repeat(43);
    const callerMachineId = (await sha256Hex(callerKey)).slice(0, 48);
    const olderOnlineId = "a".repeat(48);
    const newerOnlineId = "b".repeat(48);
    let callCount = 0;

    // Simulate live clock drift on describe() where olderOnlineId reports a later lastSeenAt
    // than newerOnlineId, and reverse machineList order between calls.
    const makeEnv = (rows: ReadonlyArray<{ id: string; linked_at: string }>) =>
      ({
        BASE_DOMAIN: "d7.semistrict.com",
        SESSION_SECRET: "test-secret-0123456789abcdef0123456789",
        USER_PROFILE_DO: {
          getByName: () => ({
            machineList: async () => [...rows],
            addMachine: async () => true,
            useRelayProof: async () => true,
          }),
        },
        MACHINE_DO: {
          getByName: (id: string) => ({
            linkedOwner: async () => (id === callerMachineId ? "usr_alice" : null),
            describe: async () => {
              callCount += 1;
              if (id === callerMachineId) {
                return {
                  environmentId: "env-macbook",
                  label: "MacBook",
                  online: true,
                  lastSeenAt: `2026-12-30T10:00:0${callCount % 9}.000Z`,
                };
              }
              if (id === olderOnlineId) {
                return {
                  environmentId: "env-dual",
                  label: "Dual Older",
                  online: true,
                  // Deliberately later lastSeenAt than newerOnlineId to prove online tie-break ignores it.
                  lastSeenAt: "2026-12-30T12:00:59.000Z",
                };
              }
              if (id === newerOnlineId) {
                return {
                  environmentId: "env-dual",
                  label: "Dual Newer",
                  online: true,
                  lastSeenAt: "2026-12-30T12:00:01.000Z",
                };
              }
              return null;
            },
          }),
        },
      }) as unknown as AppEnv;

    const forwardRows = [
      { id: callerMachineId, linked_at: "2026-12-25T00:00:00.000Z" },
      { id: olderOnlineId, linked_at: "2026-12-26T00:00:00.000Z" },
      { id: newerOnlineId, linked_at: "2026-12-28T00:00:00.000Z" },
    ];
    const reversedRows = [
      { id: callerMachineId, linked_at: "2026-12-25T00:00:00.000Z" },
      { id: newerOnlineId, linked_at: "2026-12-28T00:00:00.000Z" },
      { id: olderOnlineId, linked_at: "2026-12-26T00:00:00.000Z" },
    ];

    const sessionReq = new Request("https://d7.semistrict.com/api/dockyard/desktop-relay-session", {
      method: "POST",
      headers: {
        Authorization: `D7-Machine ${callerKey}`,
        "X-D7-Environment-Id": "env-macbook",
      },
    });
    const envForward = makeEnv(forwardRows);
    const sessionRes = await machineTransport(sessionReq, envForward, new URL(sessionReq.url));
    const { token } = (await sessionRes!.json()) as { token: string };

    const listReq1 = new Request("https://d7.semistrict.com/v1/environments", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    const list1 = (await (await machineTransport(
      listReq1,
      envForward,
      new URL(listReq1.url),
    ))!.json()) as {
      environments: Array<{ id: string; environmentId: string; endpoint: { httpBaseUrl: string } }>;
    };

    const listReq2 = new Request("https://d7.semistrict.com/v1/environments", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    const list2 = (await (await machineTransport(
      listReq2,
      makeEnv(reversedRows),
      new URL(listReq2.url),
    ))!.json()) as {
      environments: Array<{ id: string; environmentId: string; endpoint: { httpBaseUrl: string } }>;
    };

    const picked1 = list1.environments.find((item) => item.environmentId === "env-dual");
    const picked2 = list2.environments.find((item) => item.environmentId === "env-dual");
    expect(picked1?.id).toBe(newerOnlineId);
    expect(picked2?.id).toBe(newerOnlineId);
    expect(picked1?.endpoint.httpBaseUrl).toBe(`https://m-${newerOnlineId}.d7.semistrict.com`);
    expect(picked2?.endpoint.httpBaseUrl).toBe(picked1?.endpoint.httpBaseUrl);
  });
});

describe("ThreadDO sharded snapshot storage and offline handoff", () => {
  it("shards thread uploads to ThreadDO, drains legacy MachineDO chunks, reads with legacy fallback, and cleans up on shell pruning and revoke", async () => {
    const key = "T".repeat(43);
    const id = (await sha256Hex(key)).slice(0, 48);
    const threadDos = new Map<string, ThreadDO>();
    const env = {
      BASE_DOMAIN: "d7.semistrict.com",
      MACHINE_DO: {
        getByName: (name: string) => {
          if (name !== id) throw new Error(`unexpected machine ${name}`);
          return machine;
        },
      },
      THREAD_DO: {
        getByName: (name: string) => {
          let existing = threadDos.get(name);
          if (!existing) {
            existing = new ThreadDO(createDurableObjectState(), env);
            threadDos.set(name, existing);
          }
          return existing;
        },
      },
      USER_PROFILE_DO: {
        getByName: () => ({
          machineList: async () => [{ id, linked_at: "2027-01-01T00:00:00.000Z" }],
        }),
      },
    } as unknown as AppEnv;

    const machineState = createDurableObjectState();
    const machine = new MachineDO(machineState, env);
    expect(machine.enroll("gh:1", { environmentId: "env-mac", label: "Mac", machineId: id })).toBe(
      true,
    );

    // Seed a legacy snapshot directly in MachineDO to verify transparent fallback and draining.
    const legacyPayload = new TextEncoder().encode(JSON.stringify({ legacy: true })).buffer;
    machine.save("env-mac", "thread:legacy-1", "2027-01-01T00:00:00.000Z", legacyPayload);
    const legacyRead = await machine.history("gh:1", "thread:legacy-1");
    expect(legacyRead).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(legacyRead!))).toEqual({ legacy: true });

    // Upload a thread through /_d7/host — should shard into ThreadDO without writing blobs to MachineDO.
    const shardedBody = JSON.stringify({
      snapshotSequence: 5,
      projection: { thread: { id: "thr-1", title: "Sharded" } },
    });
    const uploadUrl = new URL(
      "https://d7.semistrict.com/_d7/host?id=env-mac&name=thread:thr-1&revision=2027-01-02T00:00:00.000Z",
    );
    const uploadRes = await machineTransport(
      new Request(uploadUrl, {
        method: "PUT",
        headers: { Authorization: `Bearer ${key}` },
        body: shardedBody,
      }),
      env,
      uploadUrl,
    );
    expect(uploadRes?.status).toBe(200);
    // MachineDO's own history table should NOT hold thread:thr-1 chunks, only revisions.
    expect(
      machineState.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM history WHERE name = 'thread:thr-1'")
        .toArray()[0]?.c,
    ).toBe(0);
    expect(machine.revisions("env-mac")).toMatchObject({
      "thread:thr-1": "2027-01-02T00:00:00.000Z",
    });

    // Reading via MachineDO.history() and ThreadDO.getSnapshot() returns the sharded body, isolated by owner.
    const readOwn = await machine.history("gh:1", "thread:thr-1");
    expect(new TextDecoder().decode(readOwn!)).toBe(shardedBody);
    const threadDo = threadDos.get(`${id}:thr-1`)!;
    expect(await threadDo.getSnapshot("gh:other")).toBeNull();

    // Re-uploading legacy-1 via /_d7/host shards it to ThreadDO and drains legacy chunks from MachineDO.
    const drainUrl = new URL(
      "https://d7.semistrict.com/_d7/host?id=env-mac&name=thread:legacy-1&revision=2027-01-02T00:01:00.000Z",
    );
    const drainRes = await machineTransport(
      new Request(drainUrl, {
        method: "PUT",
        headers: { Authorization: `Bearer ${key}` },
        body: JSON.stringify({ migrated: true }),
      }),
      env,
      drainUrl,
    );
    expect(drainRes?.status).toBe(200);
    expect(
      machineState.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM history WHERE name = 'thread:legacy-1'")
        .toArray()[0]?.c,
    ).toBe(0);
    expect(
      JSON.parse(new TextDecoder().decode((await machine.history("gh:1", "thread:legacy-1"))!)),
    ).toEqual({ migrated: true });

    // Record an offline handoff on thr-1 and verify persistence across subsequent snapshot updates.
    expect(
      threadDo.recordOfflineHandoff({
        owner: "gh:1",
        machineId: id,
        environmentId: "env-mac",
        threadId: "thr-1",
        handoff: {
          state: "departed",
          handoffId: "h-offline-1",
          environmentId: "env-linux",
          label: "Linux Box",
          threadId: "thread:import:abc",
          movedAt: "2027-01-02T01:00:00.000Z",
          fidelity: "partial",
        },
      }),
    ).toBe(true);
    expect(threadDo.getOfflineHandoff("gh:1")?.threadId).toBe("thread:import:abc");
    expect(threadDo.getOfflineHandoff("gh:other")).toBeNull();
    // Another owner cannot overwrite the handoff record.
    expect(
      threadDo.recordOfflineHandoff({
        owner: "gh:other",
        machineId: id,
        environmentId: "env-mac",
        threadId: "thr-1",
        handoff: {
          state: "departed",
          handoffId: "hijack",
          environmentId: "env-evil",
          label: "Evil",
          threadId: "thread:import:evil",
          movedAt: "2027-01-02T02:00:00.000Z",
          fidelity: "partial",
        },
      }),
    ).toBe(false);

    // Shell upload dropping legacy-1 deletes its ThreadDO via waitUntil cleanup.
    const shellBody = JSON.stringify({
      threads: [{ id: "thr-1" }],
      archivedThreads: [],
    });
    const shellUrl = new URL(
      "https://d7.semistrict.com/_d7/host?id=env-mac&name=shell&revision=10",
    );
    const shellRes = await machineTransport(
      new Request(shellUrl, {
        method: "PUT",
        headers: { Authorization: `Bearer ${key}` },
        body: shellBody,
      }),
      env,
      shellUrl,
    );
    expect(shellRes?.status).toBe(200);
    await machineState.background();
    expect(await threadDos.get(`${id}:legacy-1`)!.getSnapshot("gh:1")).toBeNull();
    expect(await threadDo.getSnapshot("gh:1")).not.toBeNull();

    // Revoking the machine cleans up remaining ThreadDOs too.
    await machine.revoke("gh:1");
    await machineState.background();
    expect(await threadDo.getSnapshot("gh:1")).toBeNull();
  });
});
