import { useEffect, useRef } from "react";
import { useComposerDraftStore, type ComposerThreadTarget } from "~/composerDraftStore";
import { prewarmDockyardDraftThread } from "~/lib/dockyardApi";
import { useDockyardContext } from "./DockyardOrgSwitcher";

const DRAFT_PREWARM_DEBOUNCE_MS = 250;

/**
 * Eagerly forks a dedicated per-thread Dockyard container as soon as the user begins typing
 * in a local draft thread, so pressing Send hits an already-warm `t3 serve` daemon.
 */
export function useDockyardDraftPrewarm(input: {
  readonly isLocalDraftThread: boolean;
  readonly draftTarget: ComposerThreadTarget;
  readonly threadId: string | null;
  readonly projectId: string | null;
}): void {
  const dockyardContext = useDockyardContext();
  const enabled = dockyardContext !== null && input.isLocalDraftThread;
  const hasDraftPrompt = useComposerDraftStore((store) => {
    if (!enabled) return false;
    const draft = store.getComposerDraft(input.draftTarget);
    return Boolean(draft && draft.prompt.trim().length > 0);
  });
  const prewarmedKeysRef = useRef<Set<string>>(new Set());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounces background network prewarm when a Dockyard draft prompt becomes non-empty
  useEffect(() => {
    if (!enabled || !hasDraftPrompt || !input.threadId || !input.projectId) return;
    const key = `${input.threadId}:${input.projectId}`;
    if (prewarmedKeysRef.current.has(key)) return;

    const threadId = input.threadId;
    const projectId = input.projectId;
    const timer = window.setTimeout(() => {
      prewarmedKeysRef.current.add(key);
      void prewarmDockyardDraftThread({ threadId, projectId });
    }, DRAFT_PREWARM_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [enabled, hasDraftPrompt, input.projectId, input.threadId]);
}
