import { managedRelaySessionAtom, setManagedRelaySession } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { createDesktopDockyardRelayController } from "./dockyardRelay";
import { getDynamicDockyardRelayUrl, setDynamicDockyardRelayUrl } from "./publicConfig";

const activeDisposers: Array<() => void> = [];

function installMemoryStorage() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
  };
  vi.stubGlobal("localStorage", storage);
  return store;
}

function makeHarness(
  fetchSessionResponse: () => Promise<Response>,
  options?: { readonly cleanUpAccount?: () => Promise<void> },
) {
  const cleanUpAccount = vi.fn(options?.cleanUpAccount ?? (async () => undefined));
  const refreshDiscovery = vi.fn();
  const controller = createDesktopDockyardRelayController({
    fetchSessionResponse,
    activateAuth: (accountId, readClerkToken, authOptions) => {
      setManagedRelaySession(appAtomRegistry, {
        accountId,
        readClerkToken,
        opaqueToken: authOptions.opaqueToken,
      });
    },
    deactivateAuth: () => {
      setManagedRelaySession(appAtomRegistry, null);
    },
    cleanUpAccount,
    setRelayUrl: setDynamicDockyardRelayUrl,
    refreshDiscovery,
  });
  activeDisposers.push(controller.dispose);
  return { controller, cleanUpAccount, refreshDiscovery };
}

afterEach(() => {
  vi.useRealTimers();
  while (activeDisposers.length > 0) {
    activeDisposers.pop()?.();
  }
  setManagedRelaySession(appAtomRegistry, null);
  setDynamicDockyardRelayUrl(null);
  vi.unstubAllGlobals();
});

describe("desktop Dockyard relay", () => {
  it("activates opaque-token relay auth, caches the session token, and triggers discovery", async () => {
    installMemoryStorage();
    const fetchSessionResponse = vi.fn(async () =>
      Response.json({
        relayUrl: "https://d7.semistrict.com",
        accountId: "usr_alice",
        token: "opaque-d7-relay-token-1",
      }),
    );
    const { controller, refreshDiscovery } = makeHarness(fetchSessionResponse);

    await controller.start();

    const session = appAtomRegistry.get(managedRelaySessionAtom);
    expect(session?.accountId).toBe("usr_alice");
    expect(session?.opaqueToken).toBe(true);
    expect(getDynamicDockyardRelayUrl()).toBe("https://d7.semistrict.com");
    expect(controller.hasStoredOwner()).toBe(true);
    expect(refreshDiscovery).toHaveBeenCalledTimes(1);

    // Back-to-back token reads reuse the cached opaque token within its TTL.
    const first = await session!.readClerkToken().pipe(Effect.runPromise);
    const second = await session!.readClerkToken().pipe(Effect.runPromise);
    expect(first).toBe("opaque-d7-relay-token-1");
    expect(second).toBe("opaque-d7-relay-token-1");
    expect(fetchSessionResponse).toHaveBeenCalledTimes(1);

    await controller.stop();
  });

  it("retries transient startup failures until Dockyard 7 responds", async () => {
    vi.useFakeTimers();
    installMemoryStorage();
    const fetchSessionResponse = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 503, statusText: "Unavailable" }))
      .mockResolvedValueOnce(
        Response.json({
          relayUrl: "https://d7.semistrict.com",
          accountId: "usr_alice",
          token: "opaque-d7-relay-token-retry",
        }),
      );
    const { controller } = makeHarness(fetchSessionResponse);

    await controller.start();
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(fetchSessionResponse).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchSessionResponse).toHaveBeenCalledTimes(2);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("usr_alice");
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.opaqueToken).toBe(true);

    await controller.stop();
  });

  it("blocks account switch and retains the owner marker when route cleanup fails, then succeeds on retry", async () => {
    vi.useFakeTimers();
    const store = installMemoryStorage();
    const previousOwner = JSON.stringify(["https://d7.semistrict.com", "usr_previous"]);
    store.set("d7:desktop-relay-owner", previousOwner);

    const fetchSessionResponse = vi.fn(async () =>
      Response.json({
        relayUrl: "https://d7.semistrict.com",
        accountId: "usr_alice",
        token: "opaque-token-alice",
      }),
    );
    let failCleanup = true;
    const { controller, cleanUpAccount } = makeHarness(fetchSessionResponse, {
      cleanUpAccount: async () => {
        if (failCleanup) throw new Error("catalog_locked");
      },
    });

    await controller.start();
    expect(cleanUpAccount).toHaveBeenCalledTimes(1);
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(store.get("d7:desktop-relay-owner")).toBe(previousOwner);

    // Once cleanup succeeds on retry, Alice activates and replaces the marker.
    failCleanup = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleanUpAccount).toHaveBeenCalledTimes(2);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("usr_alice");
    expect(store.get("d7:desktop-relay-owner")).toBe(
      JSON.stringify(["https://d7.semistrict.com", "usr_alice"]),
    );

    // A failed stop() also keeps the owner marker so cleanup is not forgotten.
    failCleanup = true;
    await expect(controller.stop()).rejects.toThrow("catalog_locked");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(store.get("d7:desktop-relay-owner")).toBe(
      JSON.stringify(["https://d7.semistrict.com", "usr_alice"]),
    );
  });

  it("does not let a new sign-in join an older account's pending session request", async () => {
    installMemoryStorage();
    let resolveAccountA!: (response: Response) => void;
    let resolveAccountB!: (response: Response) => void;
    const fetchSessionResponse = vi
      .fn<() => Promise<Response>>()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveAccountA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveAccountB = resolve;
          }),
      );
    const { controller } = makeHarness(fetchSessionResponse);

    const startA = controller.start();
    await controller.stop();
    const startB = controller.start();

    // B must issue its own fetch instead of joining A's in-flight promise.
    expect(fetchSessionResponse).toHaveBeenCalledTimes(2);

    resolveAccountA(
      Response.json({
        relayUrl: "https://d7.semistrict.com",
        accountId: "usr_a",
        token: "token-a",
      }),
    );
    await startA;
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    resolveAccountB(
      Response.json({
        relayUrl: "https://d7.semistrict.com",
        accountId: "usr_b",
        token: "token-b",
      }),
    );
    await startB;
    const session = appAtomRegistry.get(managedRelaySessionAtom);
    expect(session?.accountId).toBe("usr_b");
    expect(await session!.readClerkToken().pipe(Effect.runPromise)).toBe("token-b");
  });

  it("cleans up on 401 token refresh", async () => {
    vi.useFakeTimers();
    installMemoryStorage();
    const fetchSessionResponse = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(
        Response.json({
          relayUrl: "https://d7.semistrict.com",
          accountId: "usr_alice",
          token: "opaque-token-1",
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const { controller, cleanUpAccount } = makeHarness(fetchSessionResponse);

    await controller.start();
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("usr_alice");

    // Advance past the 60s cache window so token read hits /api/dockyard/desktop-relay-session.
    await vi.advanceTimersByTimeAsync(65_000);
    const session = appAtomRegistry.get(managedRelaySessionAtom);
    const refreshed = await session!.readClerkToken().pipe(Effect.runPromise);
    expect(refreshed).toBeNull();
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(getDynamicDockyardRelayUrl()).toBeNull();
    expect(cleanUpAccount).toHaveBeenCalledTimes(1);
  });

  it("clears in-memory catalog on cross-window sign-out and re-syncs on cross-window sign-in", async () => {
    const store = installMemoryStorage();
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    vi.stubGlobal("window", {
      addEventListener: (type: string, cb: (event: unknown) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(cb);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, cb: (event: unknown) => void) => {
        listeners.get(type)?.delete(cb);
      },
    });
    const emitStorage = (key: string, newValue: string | null) => {
      for (const cb of Array.from(listeners.get("storage") ?? [])) {
        cb({ key, newValue });
      }
    };

    const fetchSessionResponse = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(
        Response.json({
          relayUrl: "https://d7.semistrict.com",
          accountId: "usr_alice",
          token: "token-alice",
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          relayUrl: "https://d7.semistrict.com",
          accountId: "usr_bob",
          token: "token-bob",
        }),
      );
    const { controller, cleanUpAccount } = makeHarness(fetchSessionResponse);

    await controller.start();
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("usr_alice");

    // Another window signs out: this window deactivates and clears its catalog, while staying subscribed.
    store.delete("d7:desktop-relay-owner");
    emitStorage("d7:desktop-relay-owner", null);
    await vi.waitFor(() => {
      expect(cleanUpAccount).toHaveBeenCalledTimes(1);
    });
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(getDynamicDockyardRelayUrl()).toBeNull();

    // Another window signs in as Bob: this window re-syncs onto Bob automatically.
    const bobOwner = JSON.stringify(["https://d7.semistrict.com", "usr_bob"]);
    store.set("d7:desktop-relay-owner", bobOwner);
    emitStorage("d7:desktop-relay-owner", bobOwner);
    await vi.waitFor(() => {
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("usr_bob");
    });
    expect(store.get("d7:desktop-relay-owner")).toBe(bobOwner);
  });
});
