import type {
  AnsweredQuestionEntry,
  AnsweredQuestionPresentation,
} from "@t3tools/client-runtime/user-question";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT } from "gt-react";
import {
  ArrowRightIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronRightIcon,
  GitBranchIcon,
  PencilIcon,
  RotateCcwIcon,
} from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  QuestionStatusIcon,
  questionStatusBadgeVariant,
  questionStatusLabel,
} from "./UserQuestionDetailDialog";

export function AnsweredQuestionEntries({
  environmentId,
  entries,
  compact = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<AnsweredQuestionEntry>;
  readonly compact?: boolean;
}) {
  const attachments = entries.flatMap((entry) => entry.attachments);
  const resources = attachments.map((attachment) => ({
    _tag: "attachment" as const,
    attachmentId: attachment.id,
  }));
  const urls = useAssetUrls(environmentId, resources);
  const urlByAttachmentId = new Map(
    attachments.flatMap((attachment, index) => {
      const url = urls[index];
      return url ? [[attachment.id, url] as const] : [];
    }),
  );

  return (
    <div className={cn("divide-y divide-border/45", compact ? "space-y-0" : "")}>
      {entries.map((entry, index) => {
        const showHeaderChip =
          Boolean(entry.header) &&
          (entries.length > 1 || entry.header?.toLowerCase() !== "question");
        const hasOptionChips = entry.selectedOptionLabels.length > 0;
        const customText = entry.customAnswerText?.trim() ?? "";
        const fallbackText =
          !hasOptionChips && !customText && !entry.noneSelected ? entry.answerText.trim() : "";
        const previousText = entry.previousAnswerText ?? entry.previousAssumptionText;
        return (
          <div
            key={entry.id}
            className={cn(
              "space-y-1.5",
              index > 0 && (compact ? "pt-2.5" : "pt-3"),
              index < entries.length - 1 && (compact ? "pb-2.5" : "pb-3"),
            )}
          >
            {entry.question || showHeaderChip ? (
              <div className="space-y-1">
                {showHeaderChip && entries.length > 1 ? (
                  <span
                    className="inline-block rounded-sm bg-muted/70 px-1.5 py-0.5 text-3xs font-semibold tracking-wide text-muted-foreground uppercase"
                    dir={textDirection(entry.header ?? "")}
                  >
                    {entry.header}
                  </span>
                ) : null}
                {entry.question ? (
                  <p
                    className="whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground"
                    dir={textDirection(entry.question)}
                  >
                    {entry.question}
                  </p>
                ) : null}
              </div>
            ) : null}

            {previousText ? (
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground/80">
                <span className="line-through" dir={textDirection(previousText)}>
                  {previousText}
                </span>
                <ArrowRightIcon className="size-3 shrink-0 opacity-70" aria-hidden />
              </div>
            ) : null}

            {hasOptionChips ? (
              <div className="flex flex-wrap gap-1.5">
                {entry.selectedOptionLabels.map((label) => (
                  <span
                    key={label}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-primary/25 bg-primary/10 px-2.5 py-1 text-sm font-medium text-foreground"
                    dir={textDirection(label)}
                  >
                    <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
                    <span className="min-w-0 break-words">{label}</span>
                  </span>
                ))}
              </div>
            ) : null}

            {customText || fallbackText ? (
              <p
                className="border-s-2 border-primary/45 ps-2.5 whitespace-pre-wrap break-words text-sm font-medium leading-relaxed text-foreground"
                dir={textDirection(customText || fallbackText)}
              >
                {customText || fallbackText}
              </p>
            ) : null}

            {entry.noneSelected ? (
              <p className="text-xs italic text-muted-foreground">{entry.answerText}</p>
            ) : null}

            {entry.attachments.length > 0 ? (
              <div className="flex flex-wrap gap-2 pt-0.5">
                {entry.attachments.map((attachment) => {
                  const url = urlByAttachmentId.get(attachment.id);
                  return (
                    <a
                      key={attachment.id}
                      href={url ?? undefined}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(event) => event.stopPropagation()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs text-foreground underline-offset-2 hover:underline"
                    >
                      {attachment.type === "image" && url ? (
                        <img
                          src={url}
                          alt={attachment.name}
                          className="h-16 max-w-28 rounded object-contain"
                        />
                      ) : (
                        attachment.name
                      )}
                    </a>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function cardTitle(
  presentation: AnsweredQuestionPresentation,
  gt: ReturnType<typeof useGT>,
): string {
  const count = presentation.entries.length;
  if (presentation.kind === "overturned") {
    return gt`Updated assumption`;
  }
  if (presentation.kind === "updated") {
    return gt`${plural(
      { count },
      {
        one: "Updated answer",
        other: part`Updated ${{ count }} answers`,
      },
    )}`;
  }
  return gt`${plural(
    { count },
    {
      one: "Answered question",
      other: part`Answered ${{ count }} questions`,
    },
  )}`;
}

function CardLeadingIcon({
  presentation,
}: {
  readonly presentation: AnsweredQuestionPresentation;
}) {
  if (presentation.record && presentation.record.status !== "answered") {
    return <QuestionStatusIcon status={presentation.record.status} />;
  }
  if (presentation.kind === "overturned") {
    return <GitBranchIcon className="size-3.5 shrink-0 text-info" aria-hidden />;
  }
  if (presentation.kind === "updated") {
    return <RotateCcwIcon className="size-3.5 shrink-0 text-primary" aria-hidden />;
  }
  return <CheckCircle2Icon className="size-3.5 shrink-0 text-success" aria-hidden />;
}

export function AnsweredQuestionCard({
  environmentId,
  presentation,
  canOpen,
  canOperate,
  onOpen,
  heading,
  footer,
}: {
  readonly environmentId: EnvironmentId;
  readonly presentation: AnsweredQuestionPresentation;
  readonly canOpen: boolean;
  readonly canOperate: boolean;
  readonly onOpen: (() => void) | undefined;
  readonly heading: ReactNode;
  readonly footer: ReactNode;
}) {
  const gt = useGT();
  const interactive = canOpen && onOpen !== undefined;
  const singleHeader =
    presentation.entries.length === 1 ? presentation.entries[0]?.header?.trim() : undefined;
  const showSingleHeader = Boolean(singleHeader) && singleHeader?.toLowerCase() !== "question";
  const recordStatus = presentation.record?.status;
  const showLiveStatusBadge =
    recordStatus !== undefined && recordStatus !== "answered" && recordStatus !== "accepted";

  const handleCardClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!interactive) return;
    if (
      event.target instanceof Element &&
      event.target.closest("a, button, input, textarea, [role='button']")
    ) {
      return;
    }
    const selection = event.currentTarget.ownerDocument.defaultView?.getSelection();
    if (selection && !selection.isCollapsed) return;
    onOpen();
  };

  return (
    <div className="group @container flex flex-col items-end gap-1">
      <div
        onClick={handleCardClick}
        className={cn(
          "relative min-w-0 w-full max-w-[min(85%,36rem)] overflow-hidden rounded-2xl border border-border/75 bg-card/85 text-foreground transition-colors",
          interactive && "cursor-pointer hover:border-primary/40 hover:bg-card",
        )}
        data-answered-question-card="true"
        data-user-message-bubble=""
      >
        {heading}
        <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-muted/25 px-3.5 py-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <CardLeadingIcon presentation={presentation} />
            <span className="text-xs font-medium text-foreground">
              {cardTitle(presentation, gt)}
            </span>
            {showSingleHeader && singleHeader ? (
              <Badge variant="outline" size="sm">
                <span className="max-w-36 truncate" dir={textDirection(singleHeader)}>
                  {singleHeader}
                </span>
              </Badge>
            ) : null}
            {showLiveStatusBadge && recordStatus ? (
              <Badge variant={questionStatusBadgeVariant(recordStatus)} size="sm">
                {questionStatusLabel(recordStatus, gt)}
              </Badge>
            ) : null}
          </div>
          {interactive ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={(event) => {
                event.stopPropagation();
                onOpen();
              }}
              aria-label={canOperate ? gt`Reopen or change answer` : gt`View question details`}
            >
              {canOperate ? (
                <>
                  <PencilIcon aria-hidden />
                  <span>
                    <T>Re-answer</T>
                  </span>
                </>
              ) : (
                <>
                  <span>
                    <T>Details</T>
                  </span>
                  <ChevronRightIcon aria-hidden />
                </>
              )}
            </Button>
          ) : null}
        </div>
        <div className="px-3.5 py-3 select-text" data-thread-find-text="true">
          <AnsweredQuestionEntries environmentId={environmentId} entries={presentation.entries} />
        </div>
      </div>
      {footer}
    </div>
  );
}
