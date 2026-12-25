/** How Linux reaches the network, as chosen on this browser. Linux only reads it when it starts. */
import type { RekernelTailscaleSettings } from "@t3tools/contracts/rekernel";
import type { TailscaleSpec } from "unkernel/web";

const STORAGE_KEY = "rekernel_tailscale_v1";

interface NetworkConfig {
  /** Tailscale is on. */
  enabled?: boolean;
  only?: boolean;
  exitNode?: string;
  hostname?: string;
  authKey?: string;
  controlURL?: string;
  controlPublicKey?: string;
  /** The node's keys, as the client last reported them. */
  state?: TailscaleSpec["state"];
}

/** False until the user picks a network on this browser. */
export const isNetworkChosen = () => localStorage.getItem(STORAGE_KEY) !== null;

export function readNetworkConfig(): NetworkConfig {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export function updateNetworkConfig(change: (config: NetworkConfig) => void): void {
  const config = readNetworkConfig();
  change(config);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
}

/** Turns Tailscale on with these settings. */
export function saveTailscaleSettings(settings: RekernelTailscaleSettings): void {
  updateNetworkConfig((config) => {
    // A node key belongs to the server that accepted it.
    if ((config.controlURL ?? "") !== settings.controlUrl) delete config.state;
    config.enabled = true;
    config.only = settings.tailscaleOnly;
    config.controlURL = settings.controlUrl;
    config.controlPublicKey = settings.controlPublicKey;
    if (settings.authKey) config.authKey = settings.authKey;
    else delete config.authKey;
  });
}
