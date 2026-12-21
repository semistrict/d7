import { msg, mSource, T, useGT } from "gt-react";
import { ArrowUpIcon, BlocksIcon, PencilIcon } from "lucide-react";
import { useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import type { SidePanelPromptSuggestion } from "../../sidePanels/sidePanelSuggestionStore";
import { markdownProseDirection } from "../../textDirection";
import { ComposerBanner } from "../chat/ComposerBanner";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

interface SidePanelSuggestionActions {
  readonly sendDisabled: boolean;
  /** Resolves to whether the message went out; a failed send reports its own reason. */
  readonly onSend: () => Promise<boolean>;
  readonly onEdit: () => void;
}

function SuggestionActions({ sendDisabled, onSend, onEdit }: SidePanelSuggestionActions) {
  const [sending, setSending] = useState(false);
  const send = () => {
    setSending(true);
    void onSend().finally(() => setSending(false));
  };
  return (
    <>
      <Button size="xs" disabled={sending || sendDisabled} aria-busy={sending} onClick={send}>
        {sending ? <Spinner size="xs" /> : <ArrowUpIcon />}
        <T context="verb, sends the suggested prompt">Send</T>
      </Button>
      <Button size="xs" variant="outline" disabled={sending} onClick={onEdit}>
        <PencilIcon />
        <T context="verb, edits a suggested prompt">Edit</T>
      </Button>
    </>
  );
}

function SuggestedPrompt({ prompt }: { readonly prompt: string }) {
  const gt = useGT();
  return (
    <ComposerBanner.Scroll className="max-h-32">
      <ComposerBanner.Body
        role="note"
        aria-label={gt`Suggested prompt`}
        dir={markdownProseDirection(prompt)}
        className="pe-2 pb-1 leading-relaxed wrap-anywhere whitespace-pre-wrap"
      >
        {prompt}
      </ComposerBanner.Body>
    </ComposerBanner.Scroll>
  );
}

/** Shows the whole prompt: the panel wrote it, and Send submits it without another look. */
export function sidePanelSuggestionBannerItem(
  input: SidePanelSuggestionActions & {
    readonly suggestion: SidePanelPromptSuggestion;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const { suggestion, onDismiss, ...actions } = input;
  return {
    id: suggestion.id,
    variant: "info",
    icon: <BlocksIcon />,
    title: suggestion.label ?? resolve(msg`Suggested by ${{ panel: suggestion.panelName }}`),
    children: <SuggestedPrompt prompt={suggestion.prompt} />,
    actions: <SuggestionActions {...actions} />,
    dismissLabel: resolve(msg("Dismiss suggestion")),
    onDismiss,
  };
}
