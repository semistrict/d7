import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SidePanelId } from "@t3tools/contracts/sidePanel";
import { create } from "zustand";

export interface SidePanelPromptSuggestion {
  readonly id: string;
  readonly panelId: SidePanelId;
  readonly panelName: string;
  readonly prompt: string;
  readonly label?: string;
}

const MAX_SUGGESTIONS_PER_THREAD = 3;

interface SidePanelSuggestionStoreState {
  readonly byThreadKey: Record<string, ReadonlyArray<SidePanelPromptSuggestion>>;
  readonly suggest: (
    threadRef: ScopedThreadRef,
    suggestion: {
      readonly panelId: SidePanelId;
      readonly panelName: string;
      readonly prompt: string;
      readonly label?: string;
    },
  ) => void;
  readonly dismiss: (threadRef: ScopedThreadRef, id: string) => void;
}

const EMPTY_SUGGESTIONS: ReadonlyArray<SidePanelPromptSuggestion> = [];

let suggestionSeq = 0;

export const useSidePanelSuggestionStore = create<SidePanelSuggestionStoreState>()((set) => ({
  byThreadKey: {},
  suggest: (threadRef, suggestion) => {
    const key = scopedThreadKey(threadRef);
    const id = `sp-suggest:${++suggestionSeq}`;
    const nextItem: SidePanelPromptSuggestion = {
      id,
      panelId: suggestion.panelId,
      panelName: suggestion.panelName,
      prompt: suggestion.prompt,
      ...(suggestion.label ? { label: suggestion.label } : {}),
    };
    set((state) => {
      const current = state.byThreadKey[key] ?? EMPTY_SUGGESTIONS;
      // Replace any duplicate identical prompt from the same panel so repeated clicks stay tidy.
      const deduped = current.filter(
        (entry) => !(entry.panelId === nextItem.panelId && entry.prompt === nextItem.prompt),
      );
      return {
        byThreadKey: {
          ...state.byThreadKey,
          [key]: [...deduped, nextItem].slice(-MAX_SUGGESTIONS_PER_THREAD),
        },
      };
    });
  },
  dismiss: (threadRef, id) => {
    const key = scopedThreadKey(threadRef);
    set((state) => {
      const current = state.byThreadKey[key];
      if (!current) return state;
      const filtered = current.filter((entry) => entry.id !== id);
      if (filtered.length === current.length) return state;
      if (filtered.length === 0) {
        const { [key]: _removed, ...rest } = state.byThreadKey;
        return { byThreadKey: rest };
      }
      return { byThreadKey: { ...state.byThreadKey, [key]: filtered } };
    });
  },
}));

export function selectThreadSidePanelSuggestions(
  byThreadKey: Record<string, ReadonlyArray<SidePanelPromptSuggestion>>,
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<SidePanelPromptSuggestion> {
  if (!threadRef) return EMPTY_SUGGESTIONS;
  return byThreadKey[scopedThreadKey(threadRef)] ?? EMPTY_SUGGESTIONS;
}
