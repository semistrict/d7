/** Asks a new visitor for a network. Linux only reads it when it starts, so later costs a restart. */
import type { RekernelSetup } from "@t3tools/contracts/rekernel";

import { saveTailscaleSettings, updateNetworkConfig } from "./networkConfig.ts";
import { startWebClient } from "./webClient.ts";

declare global {
  interface Window {
    __rekernelSetup?: RekernelSetup;
  }
}

/** Where the web client shows the link that signs this browser in to the tailnet. */
const TAILSCALE_SETTINGS_PATH = "/settings/connections#browser-tailscale";

/** The answer reloads the page, which then starts Linux. */
export async function askForNetwork(): Promise<void> {
  window.__rekernelSetup = {
    start: (tailscale) => {
      if (tailscale) {
        saveTailscaleSettings(tailscale);
      } else {
        updateNetworkConfig((config) => {
          config.enabled = false;
        });
      }
      if (tailscale && !tailscale.authKey) history.replaceState(null, "", TAILSCALE_SETTINGS_PATH);
      location.reload();
    },
  };
  await startWebClient();
}
