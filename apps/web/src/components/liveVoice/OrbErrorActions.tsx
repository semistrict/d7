import { useRouter } from "@tanstack/react-router";
import { T } from "gt-react";
import { KeyRoundIcon } from "lucide-react";

import { useLiveVoiceStore } from "../../liveVoice/liveVoiceStore";
import { rekernel } from "../../rekernel/bridge";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useLocalDockyardLinkState } from "../settings/DockyardMachines";
import { Button } from "../ui/button";

/** What to do about the error the orb stopped with. */
export function OrbErrorActions({ onRetry }: { readonly onRetry: () => void }) {
  const router = useRouter();
  const needsOpenAiKey = useLiveVoiceStore((state) => state.errorNeedsOpenAiKey);
  const linked = useLocalDockyardLinkState(usePrimaryEnvironmentId())?.status === "linked";
  const openSettings = (to: "/settings/connections" | "/settings/voice", hash?: string) => {
    useLiveVoiceStore.getState().setPhase("idle");
    void router.navigate({ to, ...(hash === undefined ? {} : { hash }) });
  };
  // Dockyard 7 brings its own key, and this site is most people's first look at the orb.
  const offerSignIn = needsOpenAiKey && rekernel !== undefined && !linked;
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
      {offerSignIn ? (
        <Button
          type="button"
          size="xs"
          onClick={() => openSettings("/settings/connections", "d7-machines")}
        >
          <T>Sign in to Dockyard 7</T>
        </Button>
      ) : null}
      {needsOpenAiKey ? (
        <Button
          type="button"
          size="xs"
          variant={offerSignIn ? "outline" : "default"}
          onClick={() => openSettings("/settings/voice")}
        >
          <KeyRoundIcon className="size-3" />
          <span>
            <T>Open Voice Settings</T>
          </span>
        </Button>
      ) : (
        <Button type="button" size="xs" onClick={onRetry}>
          <T>Try again</T>
        </Button>
      )}
    </div>
  );
}
