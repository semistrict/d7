import type {
  RekernelTailscaleSettings,
  RekernelTailscaleState,
} from "@t3tools/contracts/rekernel";
import { useState } from "react";

const DEFAULTS = { tailscaleOnly: false, controlUrl: "", controlPublicKey: "" };

/** The settings Tailscale starts with, while the user edits them. */
export function useTailscaleDraft(
  saved: Omit<RekernelTailscaleState["settings"], "signedIn"> = DEFAULTS,
) {
  const [draft, setDraft] = useState<RekernelTailscaleSettings>({
    tailscaleOnly: saved.tailscaleOnly,
    controlUrl: saved.controlUrl,
    controlPublicKey: saved.controlPublicKey,
    authKey: "",
  });
  const settings: RekernelTailscaleSettings = {
    tailscaleOnly: draft.tailscaleOnly,
    controlUrl: draft.controlUrl.trim(),
    controlPublicKey: draft.controlPublicKey.trim(),
    authKey: draft.authKey.trim(),
  };
  return {
    draft,
    update: (change: Partial<RekernelTailscaleSettings>) => setDraft({ ...draft, ...change }),
    /** What to save. */
    settings,
    changed:
      settings.tailscaleOnly !== saved.tailscaleOnly ||
      settings.controlUrl !== saved.controlUrl ||
      settings.controlPublicKey !== saved.controlPublicKey ||
      settings.authKey !== "",
    controlUrlValid: settings.controlUrl === "" || URL.canParse(settings.controlUrl),
  };
}

export type TailscaleDraft = ReturnType<typeof useTailscaleDraft>;
