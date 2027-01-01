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
  let desktopRelayEpoch = 0;
  let cachedDesktopToken: {
    readonly accountId: string;
    readonly token: string;
    readonly expiresAt: number;
  } | null = null;
  let inFlightDesktopSessionFetch: Promise<DesktopRelaySessionResult> | null = null;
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

  const fetchDesktopRelaySession = (): Promise<DesktopRelaySessionResult> => {
    if (inFlightDesktopSessionFetch !== null) {
      return inFlightDesktopSessionFetch;
    }
    const request = (async (): Promise<DesktopRelaySessionResult> => {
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
    inFlightDesktopSessionFetch = request;
    void request.finally(() => {
      if (inFlightDesktopSessionFetch === request) {
        inFlightDesktopSessionFetch = null;
      }
    });
    return request;
  };

  const readToken = async (): Promise<string | null> => {
    const account = desktopRelayAccount;
    if (!account) return null;
    if (
      cachedDesktopToken &&
      cachedDesktopToken.accountId === account &&
      cachedDesktopToken.expiresAt > Date.now()
    ) {
      return cachedDesktopToken.token;
    }
    const result = await fetchDesktopRelaySession();
    if (desktopRelayAccount !== account) return null;
    if (result.kind === "unauthorized") {
      await stop();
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
      accountId: session.accountId,
      token: session.token,
      expiresAt: Date.now() + DESKTOP_TOKEN_CACHE_MS,
    };
    deps.setRelayUrl(session.relayUrl);
    return session.token;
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
    const result = await fetchDesktopRelaySession();
    if (epoch !== desktopRelayEpoch) return;
    if (result.kind === "unauthorized") {
      clearDesktopRetryState();
      if (hasStoredOwner()) {
        await stop();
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
      cachedDesktopToken = null;
      deps.deactivateAuth();
      await deps.cleanUpAccount().catch(() => undefined);
      if (epoch !== desktopRelayEpoch) return;
    }
    writeStorage(desktopOwnerKey, owner);

    desktopRelayAccount = session.accountId;
    cachedDesktopToken = {
      accountId: session.accountId,
      token: session.token,
      expiresAt: Date.now() + DESKTOP_TOKEN_CACHE_MS,
    };
    deps.setRelayUrl(session.relayUrl);
    deps.activateAuth(session.accountId, readToken, { opaqueToken: true });

    clearDesktopStorageSync();
    if (typeof window !== "undefined") {
      const onStorage = (event: StorageEvent) => {
        if (
          (event.key === desktopOwnerKey || event.key === null) &&
          readStorage(desktopOwnerKey) !== owner
        ) {
          desktopRelayAccount = null;
          cachedDesktopToken = null;
          deps.setRelayUrl(null);
          deps.deactivateAuth();
          clearDesktopStorageSync();
        }
      };
      window.addEventListener("storage", onStorage);
      removeDesktopStorageListener = () => {
        window.removeEventListener("storage", onStorage);
      };
    }

    deps.refreshDiscovery();
  };

  const start = async (): Promise<void> => {
    desktopRelayEpoch += 1;
    const epoch = desktopRelayEpoch;
    clearDesktopRetryState();
    await attemptStart(epoch, DESKTOP_RELAY_RETRY_INITIAL_MS);
  };

  const stop = async (): Promise<void> => {
    desktopRelayEpoch += 1;
    clearDesktopRetryState();
    clearDesktopStorageSync();
    const hadSession = hasStoredOwner();
    desktopRelayAccount = null;
    cachedDesktopToken = null;
    removeStorage(desktopOwnerKey);
    if (!hadSession) {
      deps.setRelayUrl(null);
      return;
    }
    deps.deactivateAuth();
    try {
      await deps.cleanUpAccount();
    } finally {
      if (desktopRelayAccount === null) {
        deps.setRelayUrl(null);
      }
    }
  };

  return {
    start,
    stop,
    hasStoredOwner,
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
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
      reportFailure: false,
      reportDefect: false,
    });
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
