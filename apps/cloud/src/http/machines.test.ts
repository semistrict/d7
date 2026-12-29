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
import type { AppEnv } from "../env.ts";
import { handleDockyardThemeAsset, resolvePublicIconAssetPath } from "../lib/dockyard-theme.ts";
import {
  MACHINE_HISTORY_CHUNK_BYTES,
  MACHINE_HISTORY_MAX_THREAD_BYTES,
  pruneThreadHistory,
  totalThreadHistoryChunks,
} from "../lib/machine-history.ts";
import { createDurableObjectState, upgradeSocket } from "../testing/durableObject.ts";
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
