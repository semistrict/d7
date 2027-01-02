import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { truncate } from "@t3tools/shared/String";
import {
  REPLY_TO_MESSAGE_TOOL_NAME,
  REPLY_TO_PREVIEW_MAX_LENGTH,
} from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";

import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import { resolveHtmlPageSource, toHtmlRenderFailure } from "../html/handlers.ts";
import { MessageToolkit } from "./tools.ts";

type UserMessageTurnItem = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

function isSteerIntent(intent: UserMessageTurnItem["inputIntent"]): boolean {
  return intent === "steer" || intent === "promoted_queued_to_steer";
}

function isHumanUserMessage(message: {
  readonly createdBy: OrchestrationV2ConversationMessage["createdBy"];
  readonly scheduledTaskId?: OrchestrationV2ConversationMessage["scheduledTaskId"];
}): boolean {
  return message.createdBy === "user" && message.scheduledTaskId === undefined;
}

function resolveTargetUserMessage(input: {
  readonly requestedMessageId?: string | undefined;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly userTurnItems: ReadonlyArray<UserMessageTurnItem>;
}): OrchestrationV2ConversationMessage | undefined {
  const userMessages = input.messages.filter((candidate) => candidate.role === "user");
  const byId = new Map<string, OrchestrationV2ConversationMessage>(
    userMessages.map((candidate) => [candidate.id, candidate]),
  );

  const requested = input.requestedMessageId?.trim();
  if (requested) {
    const direct = byId.get(requested);
    if (direct !== undefined) return direct;
    const item = input.userTurnItems.find(
      (candidate) => candidate.id === requested || candidate.messageId === requested,
    );
    return item ? byId.get(item.messageId) : undefined;
  }

  const orderedItems = [...input.userTurnItems].toSorted((a, b) => a.ordinal - b.ordinal);
  const activeRun =
    input.runs.findLast(
      (run) =>
        run.status === "running" ||
        run.status === "starting" ||
        run.status === "waiting" ||
        run.status === "preparing",
    ) ?? input.runs.at(-1);

  if (activeRun !== undefined) {
    const activeSteer = orderedItems.findLast(
      (item) =>
        item.runId === activeRun.id && isSteerIntent(item.inputIntent) && isHumanUserMessage(item),
    );
    if (activeSteer !== undefined) {
      const resolved = byId.get(activeSteer.messageId);
      if (resolved !== undefined) return resolved;
    }
  }

  const latestSteer = orderedItems.findLast(
    (item) => isSteerIntent(item.inputIntent) && isHumanUserMessage(item),
  );
  if (latestSteer !== undefined) {
    const resolved = byId.get(latestSteer.messageId);
    if (resolved !== undefined) return resolved;
  }

  const latestHumanItem = orderedItems.findLast((item) => isHumanUserMessage(item));
  if (latestHumanItem !== undefined) {
    const resolved = byId.get(latestHumanItem.messageId);
    if (resolved !== undefined) return resolved;
  }

  return userMessages.findLast((candidate) => isHumanUserMessage(candidate)) ?? userMessages.at(-1);
}

function buildReplyTargetPreview(message: OrchestrationV2ConversationMessage): {
  readonly messageId: string;
  readonly text: string;
  readonly author?: string;
} {
  let rawText = message.text;
  let author: string | undefined;

  if (message.context?.guest !== undefined) {
    rawText = message.context.guest.text;
    author = message.context.guest.name;
  } else if (message.context?.author !== undefined) {
    rawText = message.context.author.text ?? message.text;
    author = message.context.author.displayName;
  }

  const readable = isAttachmentOnlyBootstrapPrompt(rawText)
    ? ""
    : replaceComposerContextReferences(rawText, (reference) => {
        const label = reference.label.trim();
        return label.length > 0 ? label : "";
      });

  const normalized = readable.replace(/\s+/g, " ").trim();
  const preview =
    normalized.length > REPLY_TO_PREVIEW_MAX_LENGTH
      ? truncate(normalized, REPLY_TO_PREVIEW_MAX_LENGTH)
      : normalized;

  return {
    messageId: message.id,
    text: preview,
    ...(author !== undefined && author.trim().length > 0 ? { author: author.trim() } : {}),
  };
}

const handlers = {
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.succeed({
      sentMessage: input.message,
      message: "Shown to the user. Don't repeat it.",
    }),
  ),
  d7_reply_to_message: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        REPLY_TO_MESSAGE_TOOL_NAME,
      );
      const trimmedMessage = input.message?.trim() ? input.message : undefined;
      if (trimmedMessage === undefined && input.html === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Pass message, html, or both.",
        });
      }

      const threads = yield* ThreadManagementService.ThreadManagementService;
      const records = yield* threads
        .getThreadRecords(thread.threadId, ["messages", "runs", "turnItems"], {
          turnItemTypes: ["user_message"],
        })
        .pipe(
          Effect.mapError(() =>
            ToolFailures.orchestrationFailure(
              "messages",
              "Could not read messages for this thread.",
            ),
          ),
        );

      const userTurnItems = records.turnItems.filter(
        (item): item is UserMessageTurnItem => item.type === "user_message",
      );
      const target = resolveTargetUserMessage({
        requestedMessageId: input.messageId,
        messages: records.messages,
        runs: records.runs,
        userTurnItems,
      });
      if (target === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: input.messageId
            ? `User message "${input.messageId}" was not found in this thread.`
            : "No user message found in this thread to reply to.",
        });
      }

      let htmlReference;
      if (input.html !== undefined) {
        const htmlRender = yield* HtmlRender.HtmlRender;
        const source = yield* resolveHtmlPageSource(input.html);
        htmlReference = yield* htmlRender
          .publish({
            ...source,
            threadId: thread.threadId,
            title: input.html.title,
            height: input.html.height,
            recordSessionCache: false,
          })
          .pipe(Effect.mapError(toHtmlRenderFailure));
      }

      return {
        replyTo: buildReplyTargetPreview(target),
        ...(trimmedMessage !== undefined ? { sentMessage: trimmedMessage } : {}),
        ...(htmlReference !== undefined ? { htmlRender: htmlReference } : {}),
        message:
          "Replied directly to the user's message. Don't repeat it in your reply; continue your work.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
