import {
  activateManagedRelayAuthentication,
  cleanUpManagedRelayAccount,
  deactivateManagedRelayAuthentication,
} from "./managedAuth";

const ownerKey = "d7:relay-owner";
let activeAccount: string | null = null;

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
