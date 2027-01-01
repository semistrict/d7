import { managedRelaySessionAtom, setManagedRelaySession } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { createDesktopDockyardRelayController } from "./dockyardRelay";
import { getDynamicDockyardRelayUrl, setDynamicDockyardRelayUrl } from "./publicConfig";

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

function makeHarness(fetchSessionResponse: () => Promise<Response>) {
  const cleanUpAccount = vi.fn(async () => undefined);
  const refreshDiscovery = vi.fn();
  const controller = createDesktopDockyardRelayController({
    fetchSessionResponse,
    activateAuth: (accountId, readClerkToken, options) => {
      setManagedRelaySession(appAtomRegistry, {
        accountId,
        readClerkToken,
        opaqueToken: options.opaqueToken,
      });
    },
    deactivateAuth: () => {
      setManagedRelaySession(appAtomRegistry, null);
    },
    cleanUpAccount,
    setRelayUrl: setDynamicDockyardRelayUrl,
    refreshDiscovery,
  });
  return { controller, cleanUpAccount, refreshDiscovery };
}

afterEach(() => {
  vi.useRealTimers();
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

  it("cleans up previous account relay environments when switching accounts and on 401 token refresh", async () => {
    vi.useFakeTimers();
    const store = installMemoryStorage();
    store.set(
      "d7:desktop-relay-owner",
      JSON.stringify(["https://d7.semistrict.com", "usr_previous"]),
    );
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
    expect(cleanUpAccount).toHaveBeenCalledTimes(1);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("usr_alice");

    // Advance past the 60s cache window so token read hits /api/dockyard/desktop-relay-session.
    await vi.advanceTimersByTimeAsync(65_000);
    const session = appAtomRegistry.get(managedRelaySessionAtom);
    const refreshed = await session!.readClerkToken().pipe(Effect.runPromise);
    expect(refreshed).toBeNull();
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(getDynamicDockyardRelayUrl()).toBeNull();
    expect(cleanUpAccount).toHaveBeenCalledTimes(2);
  });

  it("ignores stale in-flight start responses after stop", async () => {
    installMemoryStorage();
    let resolveFetch!: (response: Response) => void;
    const fetchSessionResponse = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const { controller } = makeHarness(fetchSessionResponse);

    const pendingStart = controller.start();
    await controller.stop();
    resolveFetch(
      Response.json({
        relayUrl: "https://d7.semistrict.com",
        accountId: "usr_alice",
        token: "stale-token",
      }),
    );
    await pendingStart;

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(getDynamicDockyardRelayUrl()).toBeNull();
    expect(controller.hasStoredOwner()).toBe(false);
  });
});
