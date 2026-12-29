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
let activeAccount: string | null = null;
let desktopRelayAccount: string | null = null;
let pendingDesktopToken: { readonly token: string; readonly expiresAt: number } | null = null;

interface DesktopRelaySessionPayload {
  readonly relayUrl: string;
  readonly accountId: string;
  readonly token: string;
}

export async function stopDockyardRelay() {
  activeAccount = null;
  deactivateManagedRelayAuthentication();
  localStorage.removeItem(ownerKey);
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
  if (localStorage.getItem(ownerKey) !== owner) {
    await stopDockyardRelay();
    localStorage.setItem(ownerKey, owner);
  }
  activeAccount = config.accountId;
  activateManagedRelayAuthentication(config.accountId, readDockyardRelayToken, {
    opaqueToken: true,
  });
  window.addEventListener("storage", (event) => {
    if (
      (event.key === ownerKey || event.key === null) &&
      localStorage.getItem(ownerKey) !== owner
    ) {
      activeAccount = null;
      deactivateManagedRelayAuthentication();
      if (event.newValue) window.location.reload();
    }
  });
}

async function fetchDesktopRelaySession(): Promise<DesktopRelaySessionPayload | null> {
  const response = await fetchDockyard("/api/dockyard/desktop-relay-session", {
    method: "POST",
  });
  if (!response.ok) return null;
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
    return null;
  }
  return {
    relayUrl: parsed.relayUrl.trim(),
    accountId: parsed.accountId.trim(),
    token: parsed.token.trim(),
  };
}

async function readDesktopDockyardRelayToken(): Promise<string | null> {
  const account = desktopRelayAccount;
  if (!account) return null;
  if (pendingDesktopToken && pendingDesktopToken.expiresAt > Date.now()) {
    const cached = pendingDesktopToken.token;
    pendingDesktopToken = null;
    return cached;
  }
  const session = await fetchDesktopRelaySession().catch(() => null);
  if (desktopRelayAccount !== account) return null;
  if (!session) return null;
  setDynamicDockyardRelayUrl(session.relayUrl);
  return session.token;
}

/**
 * Connects a Dockyard-linked desktop/local app to the user's Dockyard Cloud relay so their
 * always-on Cloud environment (`CloudMachineDO`) is automatically discovered and connected.
 */
export async function startDesktopDockyardRelay(): Promise<void> {
  const session = await fetchDesktopRelaySession().catch(() => null);
  if (!session) return;
  desktopRelayAccount = session.accountId;
  pendingDesktopToken = { token: session.token, expiresAt: Date.now() + 90_000 };
  setDynamicDockyardRelayUrl(session.relayUrl);
  activateManagedRelayAuthentication(session.accountId, readDesktopDockyardRelayToken);
  void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined);
}

export async function stopDesktopDockyardRelay(): Promise<void> {
  if (desktopRelayAccount === null) return;
  desktopRelayAccount = null;
  pendingDesktopToken = null;
  setDynamicDockyardRelayUrl(null);
  deactivateManagedRelayAuthentication();
  await cleanUpManagedRelayAccount();
}
