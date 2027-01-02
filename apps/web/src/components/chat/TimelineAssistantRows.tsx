import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import { ReadAloudButton, toastReadAloudError } from "./ReadAloudButton";
import {
  clearReadAloudHover,
  hoverReadAloudWord,
  jumpReadAloudOnClick,
  readAloudHighlightRoot,
} from "../../speech/readAloudHighlight";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { MessageId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import {
  agentDelegateWorktrees,
  agentGitDirectories,
  agentWorkingDirectories,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { T, useGT, useMessages } from "gt-react";
import { use } from "react";
import { type ChatMessage } from "../../types";
import ChatMarkdown from "../ChatMarkdown";
import { LayoutGridIcon, ReplyIcon } from "lucide-react";
import {
  captureAssistantMessageOpening,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { responseContextRecord } from "~/lib/composerContextRecords";
import { Button } from "../ui/button";
import { ForkButton, ForkFromMessageButton } from "./ForkButton";
import { ProposedPlanCard } from "./ProposedPlanCard";
import { ThreadFindTimelineContext } from "./ThreadFindProvider";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { McpAppFrame } from "./McpAppFrame";
import { readResponseSubagents, useAssistantMessageText } from "../../state/entities";
import { MessageCopyButton } from "./MessageCopyButton";
import { AssistantCitationSource } from "./AssistantCitationSource";
import { resolveAssistantMessageCopyState } from "./MessagesTimeline.logic";
import { cn } from "~/lib/utils";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import { textDirection } from "@t3tools/shared/textDirection";
import { readEnvironmentThreadsWithFamily, readThreadTurnItems } from "../../state/entities";
import { useV2ItemSupport } from "../../state/v2ItemSupport";
import { TimelineRowCtx, TimelineRowActivityCtx, type TimelineRow } from "./timelineRowContext";
import { MESSAGE_HEADING_LEVEL, MessageAuthorHeading } from "./TimelineRowParts";
import { APP_BASE_NAME } from "../../branding";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AssistantTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  // The timeline holds a streaming message's row while only its text grows.
  const liveText = useAssistantMessageText(
    row.message.streaming ? ctx.threadRef : null,
    row.projectedItem?.item.id,
  );
  const text = liveText ?? row.message.text;
  const readAloudId = `${ctx.routeThreadKey}:${row.message.id}`;
  const emptyResponse = !row.message.streaming && text.trim().length === 0;
  const messageText = emptyResponse && !row.suppressEmptyResponse ? gt`(empty response)` : text;

  return (
    <>
      <div className="relative min-w-0 px-1 py-0.5">
        <MessageAuthorHeading>{APP_BASE_NAME}</MessageAuthorHeading>
        <div
          data-thread-find-text="true"
          ref={readAloudHighlightRoot(readAloudId)}
          onMouseMove={(event) => hoverReadAloudWord(readAloudId, event.nativeEvent)}
          onMouseLeave={() => clearReadAloudHover(readAloudId)}
          onClick={(event) => {
            const reading = jumpReadAloudOnClick(readAloudId, text, event.nativeEvent);
            if (reading)
              void reading.then(() => toastReadAloudError(readAloudId, gt`Could not read aloud`));
          }}
        >
          <AssistantCitationSource
            messageId={row.message.id}
            {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
            itemKey={row.id}
            request={ctx.citationRequest}
            listRef={ctx.listRef}
          >
            <ChatMarkdown
              text={messageText}
              // Adding offsets only at completion replaces static list HTML and clears selections.
              speechOffsets={ctx.readAloudEnabled && !emptyResponse}
              renderInsights
              previewMarkdownFences
              cwd={ctx.markdownCwd}
              agentDirectories={() => {
                const { threadRef, markdownCwd } = ctx;
                const reply = row.projectedItem;
                if (!threadRef || !reply || !markdownCwd) return { worked: [] };
                const items = readThreadTurnItems(threadRef);
                const visited = agentWorkingDirectories(items, reply, markdownCwd);
                return {
                  git: () =>
                    agentGitDirectories(items, reply, markdownCwd, [markdownCwd, ...visited]),
                  worked: [
                    () => visited,
                    async () =>
                      agentDelegateWorktrees(
                        items,
                        reply,
                        [markdownCwd, ...visited],
                        await readEnvironmentThreadsWithFamily(
                          threadRef.environmentId,
                          reply.sourceThreadId,
                        ),
                      ),
                  ],
                };
              }}
              threadRef={ctx.threadRef ?? undefined}
              isStreaming={Boolean(row.message.streaming)}
              streamingId={row.message.id}
              lineBreaks={shouldPreserveAssistantLineBreaks(messageText)}
              skills={ctx.skills}
              headingLevelOffset={MESSAGE_HEADING_LEVEL}
              onUseArtifactTemplate={ctx.onUseArtifactTemplate}
              onRunShellCommand={ctx.onRunShellCommand}
              onImageExpand={ctx.onImageExpand}
              mediaSizes={row.message.mediaSizes}
            />
          </AssistantCitationSource>
        </div>
        {!row.showAssistantMeta &&
        !row.assistantMetaBelow &&
        row.projectedItem?.item.status === "interrupted" ? (
          <div className="mt-1.5 flex">
            <AssistantStatusBadge status="interrupted" />
          </div>
        ) : null}
        {row.showAssistantMeta ? (
          <AssistantMessageMeta
            className="mt-1.5"
            projectedItem={row.projectedItem}
            message={row.message}
            showCopyButton={row.showAssistantCopyButton}
            copyStreaming={row.assistantCopyStreaming}
          />
        ) : null}
      </div>
    </>
  );
}

/** A phone Home Screen widget an agent saved; only the mobile app can place it. */
export function HomeWidgetTimelineRow() {
  return (
    <div className="mx-1 flex items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-sm">
      <LayoutGridIcon className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0">
        <p className="font-medium">
          <T>Home Screen widget</T>
        </p>
        <p className="text-muted-foreground text-xs">
          <T>
            Home Screen widgets aren't supported on this platform. The next version of the D7 phone
            app can add this widget.
          </T>
        </p>
      </div>
    </div>
  );
}

/** Text an agent sent with `send_to_user`, shown as its own words. */
export function SentMessageTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "sent-message" }>;
}) {
  const ctx = use(TimelineRowCtx);

  return (
    <div className="min-w-0 px-1 py-0.5">
      <MessageAuthorHeading>{APP_BASE_NAME}</MessageAuthorHeading>
      {/* Sent messages have no message id; citations name their turn item instead. */}
      <AssistantCitationSource
        messageId={MessageId.make(row.id)}
        {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
        itemKey={row.id}
        request={ctx.citationRequest}
        listRef={ctx.listRef}
      >
        <ChatMarkdown
          text={row.text}
          previewMarkdownFences
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          lineBreaks={shouldPreserveAssistantLineBreaks(row.text)}
          skills={ctx.skills}
          headingLevelOffset={MESSAGE_HEADING_LEVEL}
          onUseArtifactTemplate={ctx.onUseArtifactTemplate}
          onRunShellCommand={ctx.onRunShellCommand}
          onImageExpand={ctx.onImageExpand}
        />
      </AssistantCitationSource>
    </div>
  );
}

/**
 * An iMessage-style mid-turn reply from `d7_reply_to_message`: brings down a softened quote of the
 * original user question connected by a curved reply spine to the agent's full Markdown/HTML reply.
 */
export function MessageReplyTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "message-reply" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const activeFind = use(ThreadFindTimelineContext)?.activeFindMatch?.entryId === row.id;
  const { replyTo, text, htmlRender } = row.reply;
  const hasText = typeof text === "string" && text.trim().length > 0;
  const readAloudId = `${ctx.routeThreadKey}:${row.id}`;
  const { threadRef, onAppFullscreenChange } = ctx;
  const onFullscreenChange = (fullscreen: boolean) => onAppFullscreenChange(row.id, fullscreen);
  const selectionAction = (action: typeof ctx.onCiteAssistantText) =>
    threadRef && action
      ? (selectedText: string, sourceAnchor?: AssistantCitationSourceAnchor) =>
          action(htmlRenderCitation(threadRef, row.id, selectedText), sourceAnchor)
      : undefined;
  const canJump = ctx.onJumpToMessage !== undefined;
  const highlighted = ctx.highlightedJumpRowId === row.id;

  const quoteBubble = (
    <button
      type="button"
      disabled={!canJump}
      onClick={() => ctx.onJumpToMessage?.(replyTo.messageId)}
      data-message-reply-quote={replyTo.messageId}
      aria-label={gt`Jump to original message`}
      className={cn(
        "group/quote max-w-[85%] rounded-2xl rounded-bl-md border border-border/55 bg-message/70 px-3 py-1.5 text-left text-xs leading-snug text-message-foreground/75 transition-colors",
        canJump &&
          "cursor-pointer hover:border-border/90 hover:bg-message hover:text-message-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 focus-visible:outline-none",
      )}
    >
      {replyTo.author ? (
        <span className="mb-0.5 block text-2xs font-medium text-muted-foreground">
          {replyTo.author}
        </span>
      ) : null}
      <span
        dir={replyTo.text ? textDirection(replyTo.text) : undefined}
        className={cn("line-clamp-3 break-words", !replyTo.text && "italic text-muted-foreground")}
      >
        {replyTo.text || <T>Attachment</T>}
      </span>
    </button>
  );

  return (
    <div className="group/assistant min-w-0 px-1 py-1" data-message-reply-to={replyTo.messageId}>
      <MessageAuthorHeading>{APP_BASE_NAME}</MessageAuthorHeading>

      {/* Brought-down quoted original question with top half of curved iMessage spine. */}
      <div className="relative flex items-start pl-7">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-4 -bottom-2 left-2.5 w-4 rounded-tl-xl border-t-2 border-l-2 border-muted-foreground/25"
        />
        {canJump ? (
          <SharedTooltipTrigger render={quoteBubble} label={gt`Jump to original message`} />
        ) : (
          quoteBubble
        )}
      </div>

      {/* Agent reply body connected by bottom half of curved iMessage spine. */}
      <div className="relative mt-1.5 flex items-start pl-6">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -top-2 left-2.5 h-6 w-3.5 rounded-bl-xl border-b-2 border-l-2 border-muted-foreground/25"
        />
        <div
          className={cn(
            "min-w-0 flex-1 rounded-2xl border border-border/70 bg-card/65 px-3.5 py-2.5 transition-shadow duration-300",
            highlighted && "ring-2 ring-primary/45",
          )}
          data-message-reply-body=""
        >
          {hasText ? (
            <div
              data-thread-find-text="true"
              ref={readAloudHighlightRoot(readAloudId)}
              onMouseMove={(event) => hoverReadAloudWord(readAloudId, event.nativeEvent)}
              onMouseLeave={() => clearReadAloudHover(readAloudId)}
              onClick={(event) => {
                const reading = jumpReadAloudOnClick(readAloudId, text, event.nativeEvent);
                if (reading)
                  void reading.then(() =>
                    toastReadAloudError(readAloudId, gt`Could not read aloud`),
                  );
              }}
            >
              <AssistantCitationSource
                messageId={MessageId.make(row.id)}
                {...(threadRef ? { threadRef } : {})}
                itemKey={row.id}
                request={ctx.citationRequest}
                listRef={ctx.listRef}
              >
                <ChatMarkdown
                  text={text}
                  speechOffsets={ctx.readAloudEnabled}
                  renderInsights
                  previewMarkdownFences
                  cwd={ctx.markdownCwd}
                  threadRef={threadRef ?? undefined}
                  lineBreaks={shouldPreserveAssistantLineBreaks(text)}
                  skills={ctx.skills}
                  headingLevelOffset={MESSAGE_HEADING_LEVEL}
                  onUseArtifactTemplate={ctx.onUseArtifactTemplate}
                  onRunShellCommand={ctx.onRunShellCommand}
                  onImageExpand={ctx.onImageExpand}
                />
              </AssistantCitationSource>
            </div>
          ) : null}

          {htmlRender ? (
            <div className={cn("html-preview-lane relative min-w-0", hasText && "mt-2.5")}>
              {ctx.renderHtmlRender ? (
                ctx.renderHtmlRender({
                  kind: "html-render",
                  id: row.id,
                  createdAt: row.createdAt,
                  htmlRender,
                })
              ) : (
                <AssistantCitationSource
                  messageId={MessageId.make(row.id)}
                  itemKey={row.id}
                  {...(threadRef ? { threadRef } : {})}
                  request={ctx.citationRequest}
                  listRef={ctx.listRef}
                  textInFrame
                >
                  <HtmlRenderFrame
                    onCite={selectionAction(ctx.onCiteAssistantText)}
                    onAskInSideChat={selectionAction(ctx.onAskAssistantTextInSideChat)}
                    key={htmlRender.attachmentId}
                    environmentId={ctx.activeThreadEnvironmentId}
                    htmlRender={htmlRender}
                    threadRef={threadRef ?? undefined}
                    onFullscreenChange={onFullscreenChange}
                  />
                </AssistantCitationSource>
              )}
              <span
                aria-hidden
                data-thread-find-text
                data-thread-find-visual
                className={cn(
                  "pointer-events-none absolute inset-0 rounded-md",
                  activeFind &&
                    "outline-2 outline-(color:--app-theme-search-match-active-background,oklch(0.774202_0.151946_74.331))",
                )}
              />
            </div>
          ) : null}
        </div>
      </div>

      <div
        className={cn(
          "mt-1 flex items-center gap-2 pl-7 text-xs tabular-nums transition-opacity duration-200",
          "opacity-0 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/assistant:opacity-100 has-[[aria-describedby]]:opacity-100",
        )}
      >
        {hasText ? <MessageCopyButton text={text} variant="ghost" /> : null}
        {hasText ? (
          <ReadAloudButton
            id={readAloudId}
            text={text}
            environmentId={ctx.activeThreadEnvironmentId}
            windowsDrivePaths={ctx.windowsDrivePaths}
          />
        ) : null}
        <SharedTooltipTrigger
          render={<p className="text-muted-foreground text-xs tabular-nums" />}
          label={formatChatTimestampTooltip(row.createdAt, ctx.timestampFormat, m)}
        >
          {formatDayAwareTimestamp(row.createdAt, ctx.timestampFormat, undefined, undefined, m)}
        </SharedTooltipTrigger>
      </div>
    </div>
  );
}

function AssistantForkButton({
  projectedItem,
}: {
  readonly projectedItem: NonNullable<Extract<TimelineRow, { kind: "message" }>["projectedItem"]>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const support = useV2ItemSupport({
    environmentId: ctx.activeThreadEnvironmentId,
    sourceThreadId: projectedItem.sourceThreadId,
    sourceItemId: projectedItem.sourceItemId,
  });
  const canFork = canForkProjectedAssistantItem({
    projectedItem,
    capabilities: support.providerSession?.capabilities,
  });

  const onForkFromRun = ctx.onForkFromRun;
  if (!canFork || onForkFromRun === undefined || projectedItem.item.runId === null) return null;
  const runId = projectedItem.item.runId;

  return (
    <ForkButton
      label={gt`Fork from this response`}
      onFork={() => onForkFromRun({ sourceThreadId: projectedItem.sourceThreadId, runId })}
    />
  );
}

export function AssistantMetaTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "assistant-meta" }>;
}) {
  return (
    <div className="px-1">
      <AssistantMessageMeta
        className="mt-0.5"
        projectedItem={row.projectedItem}
        message={row.message}
        showCopyButton={row.showAssistantCopyButton}
        copyStreaming={row.assistantCopyStreaming}
        alwaysVisible
      />
    </div>
  );
}

function AssistantMessageMeta({
  className,
  projectedItem,
  message,
  showCopyButton,
  copyStreaming,
  alwaysVisible = false,
}: {
  className?: string;
  projectedItem?: Extract<TimelineRow, { kind: "message" }>["projectedItem"];
  message: ChatMessage;
  showCopyButton: boolean;
  copyStreaming: boolean;
  alwaysVisible?: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const m = useMessages();

  return (
    <div
      className={cn(
        "flex items-center gap-2 text-xs tabular-nums transition-opacity duration-200",
        alwaysVisible
          ? "opacity-100"
          : "opacity-0 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/assistant:opacity-100 has-[[aria-describedby]]:opacity-100 has-[[data-fork-busy=true]]:opacity-100",
        className,
      )}
    >
      {projectedItem && projectedItem.item.status !== "completed" ? (
        <AssistantStatusBadge status={projectedItem.item.status} />
      ) : null}
      <AssistantCopyButton
        message={message}
        showCopyButton={showCopyButton}
        streaming={copyStreaming}
      />
      {projectedItem?.item.type === "assistant_message" ? (
        ctx.onForkFromMessage === undefined ? (
          <AssistantForkButton projectedItem={projectedItem} />
        ) : (
          <ForkFromMessageButton projectedItem={projectedItem} />
        )
      ) : null}
      {!message.streaming && projectedItem ? (
        <AssistantReplyButton message={message} itemId={projectedItem.sourceItemId} />
      ) : null}
      {!copyStreaming && message.text?.trim() && (
        <ReadAloudButton
          id={`${ctx.routeThreadKey}:${message.id}`}
          text={message.text}
          environmentId={ctx.activeThreadEnvironmentId}
          windowsDrivePaths={ctx.windowsDrivePaths}
        />
      )}
      {!message.streaming && (
        <SharedTooltipTrigger
          render={<p className="text-muted-foreground text-xs tabular-nums" />}
          label={formatChatTimestampTooltip(message.updatedAt, ctx.timestampFormat, m)}
        >
          {formatDayAwareTimestamp(message.updatedAt, ctx.timestampFormat, undefined, undefined, m)}
        </SharedTooltipTrigger>
      )}
    </div>
  );
}

function AssistantReplyButton({ message, itemId }: { message: ChatMessage; itemId: TurnItemId }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const { threadRef, onReplyToResponse } = ctx;
  if (!threadRef || !onReplyToResponse || !message.text.trim()) return null;

  const reply = (ownerDocument: Document) => {
    // The meta row can sit below trailing tool rows, so the message may be virtualized away.
    const source = [
      ...ownerDocument.querySelectorAll<HTMLElement>("[data-assistant-citation-source]"),
    ].find(
      (element) =>
        element.dataset.assistantCitationSource === message.id &&
        element.dataset.assistantCitationThread === threadRef.threadId &&
        element.dataset.assistantCitationEnvironment === threadRef.environmentId,
    );
    const opening = captureAssistantMessageOpening(source ?? null, message.text);
    if (!opening) return;
    onReplyToResponse(
      responseContextRecord({
        citation: { version: 1, ...threadRef, messageId: message.id, ...opening },
        itemId,
        subagents: readResponseSubagents(threadRef, itemId),
      }),
    );
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          onClick={(event) => reply(event.currentTarget.ownerDocument)}
          aria-label={gt`Reply to this response`}
        />
      }
      label={
        <>
          <T>Reply to this response</T>
        </>
      }
    >
      <ReplyIcon className="size-3" />
    </SharedTooltipTrigger>
  );
}

function AssistantStatusBadge({ status }: { status: string }) {
  return (
    <span className="rounded-full border border-border/70 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
      {status}
    </span>
  );
}

function AssistantCopyButton({
  message,
  showCopyButton,
  streaming,
}: {
  message: ChatMessage;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const assistantCopyState = resolveAssistantMessageCopyState({
    text: message.text ?? null,
    showCopyButton,
    streaming,
  });

  if (!assistantCopyState.visible) {
    return null;
  }

  return <MessageCopyButton text={assistantCopyState.text ?? ""} variant="ghost" />;
}

export function ProposedPlanTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "proposed-plan" }>;
}) {
  const ctx = use(TimelineRowCtx);

  return (
    <div className="min-w-0 px-1 py-0.5">
      <ProposedPlanCard
        planMarkdown={row.proposedPlan.planMarkdown}
        environmentId={ctx.activeThreadEnvironmentId}
        threadRef={ctx.threadRef ?? undefined}
        cwd={ctx.markdownCwd}
        workspaceRoot={ctx.workspaceRoot}
        findActive={ctx.findActive}
        citationSource={{
          messageId: MessageId.make(row.id),
          ...(ctx.threadRef ? { threadRef: ctx.threadRef } : {}),
          itemKey: row.id,
          request: ctx.citationRequest,
          listRef: ctx.listRef,
        }}
      />
    </div>
  );
}

export function HtmlRenderTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "html-render" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const active = use(ThreadFindTimelineContext)?.activeFindMatch?.entryId === row.id;
  const { onAppFullscreenChange } = ctx;
  const onFullscreenChange = (fullscreen: boolean) => onAppFullscreenChange(row.id, fullscreen);
  const { threadRef } = ctx;
  const selectionAction = (action: typeof ctx.onCiteAssistantText) =>
    threadRef && action
      ? (text: string, sourceAnchor?: AssistantCitationSourceAnchor) =>
          action(htmlRenderCitation(threadRef, row.id, text), sourceAnchor)
      : undefined;

  if (ctx.renderHtmlRender) {
    return <div className="min-w-0 px-1">{ctx.renderHtmlRender(row)}</div>;
  }
  return (
    <div className="html-preview-lane relative min-w-0 px-1">
      <AssistantCitationSource
        messageId={MessageId.make(row.id)}
        itemKey={row.id}
        {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
        request={ctx.citationRequest}
        listRef={ctx.listRef}
        textInFrame
      >
        <HtmlRenderFrame
          onCite={selectionAction(ctx.onCiteAssistantText)}
          onAskInSideChat={selectionAction(ctx.onAskAssistantTextInSideChat)}
          key={row.htmlRender.attachmentId}
          environmentId={ctx.activeThreadEnvironmentId}
          htmlRender={row.htmlRender}
          threadRef={ctx.threadRef ?? undefined}
          onFullscreenChange={onFullscreenChange}
        />
      </AssistantCitationSource>
      {/* The highlight observer needs a data-thread-find-text node to notice this row mounting. */}
      <span
        aria-hidden
        data-thread-find-text
        data-thread-find-visual
        className={cn(
          "pointer-events-none absolute inset-0 rounded-md",
          active &&
            "outline-2 outline-(color:--app-theme-search-match-active-background,oklch(0.774202_0.151946_74.331))",
        )}
      />
    </div>
  );
}

export function McpAppTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "mcp-app" }> }) {
  const ctx = use(TimelineRowCtx);
  const { awaitingUser } = use(TimelineRowActivityCtx);

  return (
    <div className="min-w-0 px-1">
      <McpAppFrame
        key={row.mcpApp.attachmentId}
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={row.sourceThreadId}
        conversationThreadId={ctx.threadRef?.threadId ?? row.sourceThreadId}
        itemId={row.itemId}
        revision={row.revision}
        app={row.mcpApp}
        onSendMessage={ctx.onSendAppMessage}
        awaitingUser={awaitingUser}
        onFullscreenChange={(fullscreen) => ctx.onAppFullscreenChange(row.id, fullscreen)}
      />
    </div>
  );
}
