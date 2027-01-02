import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { fetchDockyard } from "~/lib/dockyardTransport";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { relayEnvironmentDiscovery } from "~/state/relay";
import {
  activateManagedRelayAuthentication,
  cleanUpManagedRelayAccount,
  deactivateManagedRelayAuthentication,
} from "./managedAuth";
import { setDynamicDockyardRelayUrl } from "./publicConfig";

const ownerKey = "d7:relay-owner";
const desktopOwnerKey = "d7:desktop-relay-owner";
const DESKTOP_TOKEN_CACHE_MS = 60_000;
const DESKTOP_RELAY_RETRY_INITIAL_MS = 2_000;
const DESKTOP_RELAY_RETRY_MAX_MS = 30_000;

let activeAccount: string | null = null;

export interface DesktopRelaySessionPayload {
  readonly relayUrl: string;
  readonly accountId: string;
  readonly token: string;
}

type DesktopRelaySessionResult =
  | { readonly kind: "ok"; readonly session: DesktopRelaySessionPayload }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "transient"; readonly message: string };

export interface DesktopDockyardRelayDeps {
  readonly fetchSessionResponse: () => Promise<Response>;
  readonly activateAuth: (
    accountId: string,
    readToken: () => Promise<string | null>,
    options: { readonly opaqueToken: true },
  ) => void;
  readonly deactivateAuth: () => void;
  readonly cleanUpAccount: () => Promise<void>;
  readonly setRelayUrl: (url: string | null) => void;
  readonly refreshDiscovery: () => void;
}

function readStorage(key: string): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

function removeStorage(key: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export async function stopDockyardRelay() {
  activeAccount = null;
  deactivateManagedRelayAuthentication();
  removeStorage(ownerKey);
  await cleanUpManagedRelayAccount();
}

async function readDockyardRelayToken() {
  const account = activeAccount;
  if (!account) return null;
  const response = await fetch("/api/dockyard/relay-session", {
    method: "POST",
    headers: { "X-D7-Account": account },
    redirect: "error",
  });
  if (activeAccount !== account) return null;
  if (response.status === 401 || response.status === 403) {
    await stopDockyardRelay();
    return null;
  }
  if (!response.ok) throw new Error(response.statusText);
  return response.text();
}

export async function startDockyardRelay(config: { accountId: string; relayUrl: string }) {
  const owner = JSON.stringify([config.relayUrl, config.accountId]);
  if (readStorage(ownerKey) !== owner) {
    await stopDockyardRelay();
    writeStorage(ownerKey, owner);
  }
  activeAccount = config.accountId;
  activateManagedRelayAuthentication(config.accountId, readDockyardRelayToken, {
    opaqueToken: true,
  });
  window.addEventListener("storage", (event) => {
    if ((event.key === ownerKey || event.key === null) && readStorage(ownerKey) !== owner) {
      activeAccount = null;
      deactivateManagedRelayAuthentication();
      if (event.newValue) window.location.reload();
    }
  });
}

export function createDesktopDockyardRelayController(deps: DesktopDockyardRelayDeps) {
  let desktopRelayAccount: string | null = null;
  let activeDesktopOwner: string | null = null;
  let desktopRelayEpoch = 0;
  let cachedDesktopToken: {
    readonly epoch: number;
    readonly accountId: string;
    readonly token: string;
    readonly expiresAt: number;
  } | null = null;
  let inFlightDesktopSessionFetch: {
    readonly epoch: number;
    readonly promise: Promise<DesktopRelaySessionResult>;
  } | null = null;
  let desktopRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let removeDesktopRetryListeners: (() => void) | null = null;
  let removeDesktopStorageListener: (() => void) | null = null;

  const clearDesktopRetryState = (): void => {
    if (desktopRetryTimer !== null) {
      clearTimeout(desktopRetryTimer);
      desktopRetryTimer = null;
    }
    removeDesktopRetryListeners?.();
    removeDesktopRetryListeners = null;
  };

  const clearDesktopStorageSync = (): void => {
    removeDesktopStorageListener?.();
    removeDesktopStorageListener = null;
  };

  const hasStoredOwner = (): boolean =>
    desktopRelayAccount !== null || readStorage(desktopOwnerKey) !== null;

  const fetchDesktopRelaySession = (epoch: number): Promise<DesktopRelaySessionResult> => {
    if (inFlightDesktopSessionFetch !== null && inFlightDesktopSessionFetch.epoch === epoch) {
      return inFlightDesktopSessionFetch.promise;
    }
    const promise = (async (): Promise<DesktopRelaySessionResult> => {
      try {
        const response = await deps.fetchSessionResponse();
        if (response.status === 401 || response.status === 403) {
          return { kind: "unauthorized" };
        }
        if (!response.ok) {
          return {
            kind: "transient",
            message: response.statusText || `HTTP ${response.status}`,
          };
        }
        const parsed = (await response
          .json()
          .catch(() => null)) as Partial<DesktopRelaySessionPayload> | null;
        if (
          !parsed ||
          typeof parsed.relayUrl !== "string" ||
          typeof parsed.accountId !== "string" ||
          typeof parsed.token !== "string" ||
          !parsed.relayUrl.trim() ||
          !parsed.accountId.trim() ||
          !parsed.token.trim()
        ) {
          return { kind: "transient", message: "invalid_relay_session" };
        }
        return {
          kind: "ok",
          session: {
            relayUrl: parsed.relayUrl.trim(),
            accountId: parsed.accountId.trim(),
            token: parsed.token.trim(),
          },
        };
      } catch (error) {
        return {
          kind: "transient",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    })();
    const entry = { epoch, promise };
    inFlightDesktopSessionFetch = entry;
    void promise.finally(() => {
      if (inFlightDesktopSessionFetch === entry) {
        inFlightDesktopSessionFetch = null;
      }
    });
    return promise;
  };

  const makeTokenReader = (epoch: number, account: string) => async (): Promise<string | null> => {
    if (epoch !== desktopRelayEpoch || desktopRelayAccount !== account) return null;
    if (
      cachedDesktopToken &&
      cachedDesktopToken.epoch === epoch &&
      cachedDesktopToken.accountId === account &&
      cachedDesktopToken.expiresAt > Date.now()
    ) {
      return cachedDesktopToken.token;
    }
    const result = await fetchDesktopRelaySession(epoch);
    if (epoch !== desktopRelayEpoch || desktopRelayAccount !== account) return null;
    if (result.kind === "unauthorized") {
      await stop().catch(() => undefined);
      return null;
    }
    if (result.kind !== "ok") {
      throw new Error(result.message);
    }
    const { session } = result;
    if (session.accountId !== account) {
      void start();
      return null;
    }
    cachedDesktopToken = {
      epoch,
      accountId: session.accountId,
      token: session.token,
      expiresAt: Date.now() + DESKTOP_TOKEN_CACHE_MS,
    };
    deps.setRelayUrl(session.relayUrl);
    return session.token;
  };

  const ensureDesktopStorageSync = (): void => {
    if (removeDesktopStorageListener !== null || typeof window === "undefined") return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== desktopOwnerKey && event.key !== null) return;
      const nextOwner = readStorage(desktopOwnerKey);
      if (nextOwner === activeDesktopOwner) return;
      // Another window changed or cleared the signed-in account: invalidate local work,
      // clean up this window's in-memory catalog without touching the new owner marker,
      // and re-sync if a new owner replaced the old one.
      desktopRelayEpoch += 1;
      const cleanupEpoch = desktopRelayEpoch;
      clearDesktopRetryState();
      inFlightDesktopSessionFetch = null;
      desktopRelayAccount = null;
      activeDesktopOwner = null;
      cachedDesktopToken = null;
      deps.deactivateAuth();
      void deps.cleanUpAccount().then(
        () => {
          if (cleanupEpoch !== desktopRelayEpoch) return;
          const currentOwner = readStorage(desktopOwnerKey);
          if (currentOwner !== null) {
            void start();
          } else {
            deps.setRelayUrl(null);
          }
        },
        () => {
          if (cleanupEpoch !== desktopRelayEpoch) return;
          if (readStorage(desktopOwnerKey) !== null) {
            scheduleDesktopRelayRetry(cleanupEpoch, DESKTOP_RELAY_RETRY_INITIAL_MS);
          }
        },
      );
    };
    window.addEventListener("storage", onStorage);
    removeDesktopStorageListener = () => {
      window.removeEventListener("storage", onStorage);
    };
  };

  const scheduleDesktopRelayRetry = (epoch: number, delayMs: number): void => {
    clearDesktopRetryState();
    if (epoch !== desktopRelayEpoch) return;
    const trigger = () => {
      if (epoch !== desktopRelayEpoch) return;
      clearDesktopRetryState();
      void attemptStart(epoch, Math.min(delayMs * 2, DESKTOP_RELAY_RETRY_MAX_MS));
    };
    desktopRetryTimer = setTimeout(trigger, delayMs);
    if (typeof window !== "undefined") {
      const retryNow = () => {
        if (epoch !== desktopRelayEpoch) return;
        clearDesktopRetryState();
        void attemptStart(epoch, DESKTOP_RELAY_RETRY_INITIAL_MS);
      };
      window.addEventListener("online", retryNow);
      window.addEventListener("focus", retryNow);
      removeDesktopRetryListeners = () => {
        window.removeEventListener("online", retryNow);
        window.removeEventListener("focus", retryNow);
      };
    }
  };

  const attemptStart = async (epoch: number, nextRetryDelayMs: number): Promise<void> => {
    const result = await fetchDesktopRelaySession(epoch);
    if (epoch !== desktopRelayEpoch) return;
    if (result.kind === "unauthorized") {
      clearDesktopRetryState();
      if (hasStoredOwner()) {
        await stop().catch(() => undefined);
      }
      return;
    }
    if (result.kind !== "ok") {
      scheduleDesktopRelayRetry(epoch, nextRetryDelayMs);
      return;
    }

    clearDesktopRetryState();
    const { session } = result;
    const owner = JSON.stringify([session.relayUrl, session.accountId]);
    const storedOwner = readStorage(desktopOwnerKey);
    if (storedOwner !== null && storedOwner !== owner) {
      desktopRelayAccount = null;
      activeDesktopOwner = null;
      cachedDesktopToken = null;
      deps.deactivateAuth();
      try {
        await deps.cleanUpAccount();
      } catch {
        // Keep the previous owner marker and stay signed out until route cleanup succeeds.
        if (epoch === desktopRelayEpoch) {
          scheduleDesktopRelayRetry(epoch, nextRetryDelayMs);
        }
        return;
      }
      if (epoch !== desktopRelayEpoch) return;
    }
    writeStorage(desktopOwnerKey, owner);

    desktopRelayAccount = session.accountId;
    activeDesktopOwner = owner;
    cachedDesktopToken = {
      epoch,
      accountId: session.accountId,
      token: session.token,
      expiresAt: Date.now() + DESKTOP_TOKEN_CACHE_MS,
    };
    deps.setRelayUrl(session.relayUrl);
    deps.activateAuth(session.accountId, makeTokenReader(epoch, session.accountId), {
      opaqueToken: true,
    });
    ensureDesktopStorageSync();
    deps.refreshDiscovery();
  };

  const start = async (): Promise<void> => {
    desktopRelayEpoch += 1;
    const epoch = desktopRelayEpoch;
    clearDesktopRetryState();
    inFlightDesktopSessionFetch = null;
    ensureDesktopStorageSync();
    await attemptStart(epoch, DESKTOP_RELAY_RETRY_INITIAL_MS);
  };

  const stop = async (): Promise<void> => {
    desktopRelayEpoch += 1;
    const epoch = desktopRelayEpoch;
    clearDesktopRetryState();
    inFlightDesktopSessionFetch = null;
    const hadSession = hasStoredOwner();
    desktopRelayAccount = null;
    activeDesktopOwner = null;
    cachedDesktopToken = null;
    if (!hadSession) {
      clearDesktopStorageSync();
      deps.setRelayUrl(null);
      return;
    }
    deps.deactivateAuth();
    // Keep the owner marker in place until cleanup succeeds so a failed cleanup is retried on
    // the next start/stop rather than activating another account over stale routes.
    await deps.cleanUpAccount();
    if (epoch !== desktopRelayEpoch) return;
    removeStorage(desktopOwnerKey);
    deps.setRelayUrl(null);
  };

  return {
    start,
    stop,
    hasStoredOwner,
    dispose: () => {
      desktopRelayEpoch += 1;
      clearDesktopRetryState();
      clearDesktopStorageSync();
      inFlightDesktopSessionFetch = null;
      desktopRelayAccount = null;
      activeDesktopOwner = null;
      cachedDesktopToken = null;
    },
  };
}

const desktopDockyardRelay = createDesktopDockyardRelayController({
  fetchSessionResponse: () =>
    fetchDockyard("/api/dockyard/desktop-relay-session", { method: "POST" }),
  activateAuth: (accountId, readToken, options) =>
    activateManagedRelayAuthentication(accountId, readToken, options),
  deactivateAuth: deactivateManagedRelayAuthentication,
  cleanUpAccount: cleanUpManagedRelayAccount,
  setRelayUrl: setDynamicDockyardRelayUrl,
  refreshDiscovery: () => {
    void runAtomCommand(
      appAtomRegistry,
      relayEnvironmentDiscovery.refreshAfterMutation,
      undefined,
      {
        reportFailure: false,
        reportDefect: false,
      },
    );
  },
});

export function hasStoredDesktopDockyardRelayOwner(): boolean {
  return desktopDockyardRelay.hasStoredOwner();
}

/**
 * Connects a Dockyard-linked desktop/local app to the user's Dockyard Cloud relay so all
 * environments signed into the same account (other machines and Dockyard Cloud) are
 * automatically discovered and registered.
 */
export function startDesktopDockyardRelay(): Promise<void> {
  return desktopDockyardRelay.start();
}

export function stopDesktopDockyardRelay(): Promise<void> {
  return desktopDockyardRelay.stop();
}
