import { T, useGT, useMessages, Var } from "gt-react";
import { ArrowUpIcon, PencilIcon, XIcon } from "lucide-react";
import { useEffect, useState, type FormEvent, type KeyboardEvent } from "react";
import { markdownProseDirection } from "~/textDirection";
import { formatRelativeElapsed } from "~/timestampFormat";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { MentionTextarea } from "./MentionField";
import { resolveThreadPromptSuggestion, type OrgThreadPromptSuggestion } from "./multiplayerApi";
import {
  applyPromptSuggestionUpdated,
  loadThreadPromptSuggestions,
  useThreadPromptSuggestions,
} from "./multiplayerLiveStore";
import { RichMentionText } from "./RichMentionText";

export interface ThreadPromptSuggestionsTrayProps {
  readonly threadId: string;
  readonly isOwner: boolean;
  readonly ownerLabel?: string | undefined;
  readonly disabledSend?: boolean | undefined;
  readonly onSendSuggestion?:
    | ((text: string, suggestion: OrgThreadPromptSuggestion) => Promise<boolean>)
    | undefined;
}

function ThreadPromptSuggestionsTrayConnected({
  threadId,
  isOwner,
  ownerLabel,
  disabledSend = false,
  onSendSuggestion,
  currentUserId,
}: ThreadPromptSuggestionsTrayProps & { readonly currentUserId: string }) {
  const gt = useGT();
  const m = useMessages();
  const suggestions = useThreadPromptSuggestions(threadId);
  const [busySuggestion, setBusySuggestion] = useState<{
    readonly id: string;
    readonly action: "send" | "dismiss";
  } | null>(null);
  const [editing, setEditing] = useState<{
    readonly id: string;
    readonly text: string;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads pending prompt suggestions when switching threads
  useEffect(() => {
    void loadThreadPromptSuggestions(threadId);
  }, [threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- periodically refreshes relative timestamps while suggestions are visible
  useEffect(() => {
    if (suggestions.length === 0) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, [suggestions.length]);

  if (suggestions.length === 0) {
    return null;
  }

  const resolvedOwnerLabel = ownerLabel?.trim() || gt`the owner`;

  const handleSend = async (suggestion: OrgThreadPromptSuggestion, textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!onSendSuggestion || trimmed === "" || busySuggestion !== null || disabledSend) return;
    setBusySuggestion({ id: suggestion.id, action: "send" });
    const sendResult = await onSendSuggestion(trimmed, suggestion).then(
      (ok) => ({ ok, error: null as string | null }),
      (error: unknown) => ({
        ok: false,
        error: error instanceof Error ? error.message : gt`Could not send suggested prompt`,
      }),
    );
    if (!sendResult.ok) {
      setBusySuggestion(null);
      if (sendResult.error !== null) {
        toastManager.add({
          type: "error",
          title: gt`Could not send suggested prompt`,
          description: sendResult.error,
        });
      }
      return;
    }

    const resolveResult = await resolveThreadPromptSuggestion(threadId, suggestion.id, {
      action: "sent",
    });
    setBusySuggestion(null);
    setEditing((current) => (current?.id === suggestion.id ? null : current));
    if (!resolveResult.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not mark suggestion as sent`,
        description: resolveResult.error,
      });
      return;
    }
    applyPromptSuggestionUpdated(resolveResult.data.suggestion);
  };

  const handleDismiss = async (suggestion: OrgThreadPromptSuggestion) => {
    if (busySuggestion !== null) return;
    setBusySuggestion({ id: suggestion.id, action: "dismiss" });
    const result = await resolveThreadPromptSuggestion(threadId, suggestion.id, {
      action: "dismissed",
    });
    setBusySuggestion(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: isOwner ? gt`Could not dismiss suggestion` : gt`Could not cancel suggestion`,
        description: result.error,
      });
      return;
    }
    setEditing((current) => (current?.id === suggestion.id ? null : current));
    applyPromptSuggestionUpdated(result.data.suggestion);
  };

  return (
    <div
      data-thread-prompt-suggestions="true"
      className="flex flex-col divide-y divide-border/60 rounded-xl border border-primary/25 bg-card/95 px-3 py-2 shadow-xs"
    >
      {suggestions.map((suggestion) => {
        const isRowBusy = busySuggestion?.id === suggestion.id;
        const isAnyBusy = busySuggestion !== null;
        const isEditingRow = isOwner && editing?.id === suggestion.id;
        const editedText = isEditingRow ? editing.text : "";
        const relativeTime = formatRelativeElapsed(
          Math.max(0, nowMs - suggestion.createdAt),
          m,
        ).label;
        const isOwnSuggestion = suggestion.authorUserId === currentUserId;

        const handleEditSubmit = (event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          void handleSend(suggestion, editedText);
        };

        const handleEditKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
          if (event.key === "Escape") {
            event.preventDefault();
            if (!isRowBusy) {
              setEditing(null);
            }
            return;
          }
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.altKey &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            if (!event.repeat) {
              void handleSend(suggestion, editedText);
            }
          }
        };

        return (
          <div
            key={suggestion.id}
            data-prompt-suggestion-id={suggestion.id}
            className="flex flex-col gap-1.5 py-1.5 first:pt-0.5 last:pb-0.5"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
                <DockyardMemberAvatar
                  displayName={suggestion.authorDisplayName}
                  avatarUrl={suggestion.authorAvatarUrl}
                  size="xs"
                  tone={isOwnSuggestion ? "primary" : "info"}
                />
                <span className="truncate font-medium text-foreground">
                  {suggestion.authorDisplayName}
                </span>
                {isOwner ? (
                  <span className="truncate text-2xs text-muted-foreground">
                    <T>suggested a prompt</T>
                  </span>
                ) : (
                  <Badge variant="secondary" size="sm">
                    <T>Pending</T>
                  </Badge>
                )}
                <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                  {relativeTime}
                </span>
              </div>

              {isOwner ? (
                isEditingRow ? null : (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      data-suggestion-send="true"
                      disabled={isAnyBusy || disabledSend || !onSendSuggestion}
                      aria-busy={isRowBusy && busySuggestion?.action === "send"}
                      onClick={() => void handleSend(suggestion, suggestion.text)}
                    >
                      {isRowBusy && busySuggestion?.action === "send" ? (
                        <Spinner size="xs" />
                      ) : (
                        <ArrowUpIcon />
                      )}
                      <T context="verb, sends the suggested prompt">Send</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-suggestion-edit="true"
                      disabled={isAnyBusy}
                      onClick={() => setEditing({ id: suggestion.id, text: suggestion.text })}
                    >
                      <PencilIcon />
                      <T context="verb, edits a suggested prompt">Edit</T>
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      data-suggestion-dismiss="true"
                      disabled={isAnyBusy}
                      aria-label={gt`Dismiss suggestion`}
                      onClick={() => void handleDismiss(suggestion)}
                    >
                      <XIcon />
                    </Button>
                  </div>
                )
              ) : isOwnSuggestion ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  data-suggestion-cancel="true"
                  disabled={isAnyBusy}
                  aria-busy={isRowBusy && busySuggestion?.action === "dismiss"}
                  onClick={() => void handleDismiss(suggestion)}
                >
                  {isRowBusy && busySuggestion?.action === "dismiss" ? <Spinner size="xs" /> : null}
                  <T context="verb, cancels a pending prompt suggestion">Cancel</T>
                </Button>
              ) : null}
            </div>

            {isEditingRow ? (
              <form onSubmit={handleEditSubmit} className="flex flex-col gap-1.5 pl-5.5">
                <MentionTextarea
                  autoFocus
                  size="sm"
                  rows={2}
                  menuSide="top"
                  aria-label={gt`Edit suggested prompt`}
                  dir={markdownProseDirection(editedText)}
                  value={editedText}
                  disabled={isRowBusy}
                  onValueChange={(nextValue) =>
                    setEditing((current) =>
                      current?.id === suggestion.id ? { ...current, text: nextValue } : current,
                    )
                  }
                  onKeyDown={handleEditKeyDown}
                />
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    disabled={isRowBusy}
                    onClick={() => setEditing(null)}
                  >
                    <T context="verb, cancels editing a suggested prompt">Cancel</T>
                  </Button>
                  <Button
                    type="submit"
                    size="xs"
                    variant="default"
                    data-suggestion-edit-send="true"
                    disabled={
                      isAnyBusy || disabledSend || !onSendSuggestion || editedText.trim() === ""
                    }
                    aria-busy={isRowBusy && busySuggestion?.action === "send"}
                  >
                    {isRowBusy && busySuggestion?.action === "send" ? (
                      <Spinner size="xs" />
                    ) : (
                      <ArrowUpIcon />
                    )}
                    <T context="verb, sends the edited prompt suggestion">Send</T>
                  </Button>
                </div>
              </form>
            ) : (
              <div className="flex flex-col gap-0.5 pl-5.5">
                <p
                  dir={markdownProseDirection(suggestion.text)}
                  className="text-xs leading-relaxed whitespace-pre-wrap text-foreground"
                >
                  <RichMentionText text={suggestion.text} />
                </p>
                {!isOwner ? (
                  <p className="text-2xs text-muted-foreground">
                    <T>
                      Waiting for <Var>{resolvedOwnerLabel}</Var>
                    </T>
                  </p>
                ) : null}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ThreadPromptSuggestionsTray(props: ThreadPromptSuggestionsTrayProps) {
  const context = useDockyardContext();
  if (!context) return null;
  return <ThreadPromptSuggestionsTrayConnected {...props} currentUserId={context.user.userId} />;
}
