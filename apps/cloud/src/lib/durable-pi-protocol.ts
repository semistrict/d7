import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  LiveDoc,
  ToolResultEntry,
  UserEntry,
  type ConversationView,
  type EntryRecord,
  type LiveState,
} from "@earendil-works/pi-durable";
import {
  CommandId,
  isRuntimeModeAbove,
  MessageId,
  NodeId,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationMessageContext,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2NextTurnMessage,
  type PersistentThreadIdentity,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  DURABLE_PI_DEFAULT_MODEL_SLUG,
  DURABLE_PI_PROVIDER_INSTANCE_ID,
} from "./durable-pi-models.ts";

const encodeThreadProjection = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadProjection),
);
const encodeThreadShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadShell));
export const encodeDurablePiMcpThreadReadResult = Schema.encodeSync(
  Schema.toCodecJson(OrchestratorMcpThreadReadResult),
);
export const encodeDurablePiMcpThreadSendResult = Schema.encodeSync(
  Schema.toCodecJson(OrchestratorMcpThreadSendResult),
);
export const encodeDurablePiMcpThreadInterruptResult = Schema.encodeSync(
  Schema.toCodecJson(OrchestratorMcpThreadInterruptResult),
);

export interface DurablePiThreadMeta {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly modelSlug: string;
  readonly runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly interactionMode: "default" | "plan";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly workspaceDir?: string | null;
  readonly userMessageIds?: ReadonlyArray<string>;
  readonly userDisplayTextByPrompt?: ReadonlyMap<string, string>;
  readonly userContextByPrompt?: ReadonlyMap<string, OrchestrationMessageContext>;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archivedAt: number | null;
  readonly deletedAt: number | null;
  readonly pinnedAt: number | null;
  readonly settledAt: number | null;
  readonly settledOverride: "settled" | "active" | null;
  readonly lastVisitedAt: number | null;
  readonly persistentIdentity?: PersistentThreadIdentity | null;
  readonly nextTurnMessages?: ReadonlyArray<OrchestrationV2NextTurnMessage>;
  readonly createdBy?: "user" | "agent" | "system";
  readonly creationSource?: "web" | "mobile" | "mcp" | "provider" | "server";
}

function toUtc(ms: number): DateTime.Utc {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  return DateTime.makeUnsafe(safeMs);
}

function extractUserText(msg: UserMessage): string {
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .map((block) => (block && typeof block === "object" && block.type === "text" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

function extractToolResultText(msg: ToolResultMessage): string {
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .map((block) => (block && typeof block === "object" && block.type === "text" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

interface ParsedToolCallBlock {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

function extractAssistantParts(msg: AssistantMessage): {
  readonly text: string;
  readonly thinking: string;
  readonly toolCalls: ReadonlyArray<ParsedToolCallBlock>;
} {
  const textParts: Array<string> = [];
  const thinkingParts: Array<string> = [];
  const toolCalls: Array<ParsedToolCallBlock> = [];
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        thinkingParts.push(block.thinking);
      } else if (block.type === "toolCall") {
        toolCalls.push({
          id: typeof block.id === "string" && block.id ? block.id : `tc_${toolCalls.length}`,
          name: typeof block.name === "string" && block.name ? block.name : "tool",
          arguments:
            block.arguments &&
            typeof block.arguments === "object" &&
            !Array.isArray(block.arguments)
              ? (block.arguments as Record<string, unknown>)
              : {},
        });
      }
    }
  }
  return {
    text: textParts.join(""),
    thinking: thinkingParts.join("\n"),
    toolCalls,
  };
}

const DURABLE_PI_PROVIDER_CAPABILITIES: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: false,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "none",
    nativeTurnIds: "none",
    nativeItemIds: "none",
    nativeRequestIds: "none",
  },
  runtimePolicy: {
    enforcement: "client-boundary",
  },
};

function buildToolTurnItem(input: {
  readonly itemId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly ordinal: number;
  readonly call: ParsedToolCallBlock;
  readonly status: OrchestrationV2TurnItem["status"];
  readonly outputText?: string;
  readonly isError?: boolean;
  readonly details?: Record<string, unknown> | null;
  readonly startedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc;
}): OrchestrationV2TurnItem {
  const base = {
    id: TurnItemId.make(input.itemId),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: input.status,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    updatedAt: input.updatedAt,
  };

  if (input.call.name === "bash") {
    const cmd =
      typeof input.call.arguments.command === "string" ? input.call.arguments.command : "";
    const backend = typeof input.details?.backend === "string" ? input.details.backend : null;
    const exitCode =
      typeof input.details?.exitCode === "number" ? input.details.exitCode : undefined;
    const title = backend ? `bash (${backend})` : "bash";
    return {
      ...base,
      type: "command_execution",
      title,
      input: cmd,
      ...(input.outputText !== undefined ? { output: input.outputText } : {}),
      ...(input.isError ? { outputIndicatesFailure: true } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }

  if (input.call.name === "write" || input.call.name === "edit") {
    const fileName =
      (typeof input.details?.path === "string" && input.details.path) ||
      (typeof input.call.arguments.path === "string" && input.call.arguments.path) ||
      "workspace";
    const additions =
      typeof input.details?.additions === "number" ? input.details.additions : undefined;
    const deletions =
      typeof input.details?.deletions === "number" ? input.details.deletions : undefined;
    const oldStr = typeof input.details?.oldStr === "string" ? input.details.oldStr : undefined;
    const newStr = typeof input.details?.newStr === "string" ? input.details.newStr : undefined;
    return {
      ...base,
      type: "file_change",
      title: `${input.call.name} ${fileName}`,
      fileName,
      ...(additions !== undefined ? { additions } : {}),
      ...(deletions !== undefined ? { deletions } : {}),
      ...(oldStr !== undefined ? { oldStr } : {}),
      ...(newStr !== undefined ? { newStr } : {}),
    };
  }

  if (input.call.name === "grep" || input.call.name === "find") {
    const pattern =
      typeof input.call.arguments.pattern === "string"
        ? input.call.arguments.pattern
        : typeof input.call.arguments.path === "string"
          ? input.call.arguments.path
          : undefined;
    return {
      ...base,
      type: "file_search",
      title: pattern ? `${input.call.name} ${pattern}` : input.call.name,
      ...(pattern ? { pattern } : {}),
    };
  }

  return {
    ...base,
    type: "dynamic_tool",
    title: input.call.name,
    toolName: input.call.name,
    input: input.call.arguments,
    ...(input.outputText !== undefined ? { output: input.outputText } : {}),
  };
}

/**
 * Projects a Pi Durable `ConversationView` (entries + `pi.live` document) and thread metadata
 * into both a contract-valid `OrchestrationV2ThreadProjection` and `OrchestrationV2ThreadShell`.
 */
export function buildDurablePiProjectionAndShell(input: {
  readonly meta: DurablePiThreadMeta;
  readonly entries: ReadonlyArray<EntryRecord>;
  readonly live?: LiveState | null;
  readonly nowMs?: number;
}): {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly shell: OrchestrationV2ThreadShell;
  readonly encodedProjection: Record<string, unknown>;
  readonly encodedShell: Record<string, unknown>;
} {
  const { meta, entries } = input;
  const live = input.live ?? null;
  const nowMs = input.nowMs ?? Date.now();
  const threadId = ThreadId.make(meta.threadId);
  const projectId = ProjectId.make(meta.projectId);
  const providerInstanceId = ProviderInstanceId.make(DURABLE_PI_PROVIDER_INSTANCE_ID);
  const modelSlug = meta.modelSlug || DURABLE_PI_DEFAULT_MODEL_SLUG;
  const modelSelection = {
    instanceId: providerInstanceId,
    model: modelSlug,
  };
  const createdBy = meta.createdBy ?? "user";
  const creationSource = meta.creationSource ?? "web";

  // Index tool results by toolCallId so tool calls resolve their outputs in-place.
  const toolResultsByCallId = new Map<
    string,
    {
      readonly text: string;
      readonly isError: boolean;
      readonly details: Record<string, unknown> | null;
      readonly timestamp: number;
    }
  >();
  for (const entry of entries) {
    if (!ToolResultEntry.is(entry) || !entry.model) continue;
    for (const m of entry.model) {
      if (m && m.role === "toolResult") {
        const tr = m as ToolResultMessage;
        toolResultsByCallId.set(tr.toolCallId, {
          text: extractToolResultText(tr),
          isError: Boolean(tr.isError),
          details:
            tr.details && typeof tr.details === "object" && !Array.isArray(tr.details)
              ? (tr.details as Record<string, unknown>)
              : null,
          timestamp: tr.timestamp || nowMs,
        });
      }
    }
  }

  const providerSessionId = ProviderSessionId.make(`psess_${meta.threadId}`);
  const providerThreadId = ProviderThreadId.make(`pthread_${meta.threadId}`);
  const providerDriver = ProviderDriverKind.make("pi");

  const runs: Array<OrchestrationV2Run> = [];
  const attempts: Array<OrchestrationV2RunAttempt> = [];
  const providerTurns: Array<OrchestrationV2ProviderTurn> = [];
  const messages: Array<OrchestrationV2ConversationMessage> = [];
  const turnItems: Array<OrchestrationV2TurnItem> = [];

  let currentRunId: RunId | null = null;
  let currentProviderTurnId: ProviderTurnId | null = null;
  let currentRunOrdinal = 0;
  let currentRunIndex = -1;
  let userEntryIndex = 0;
  let latestUserMessageAt: DateTime.Utc | null = null;
  let latestUserAuthoredMessageAt: DateTime.Utc | null = null;
  let latestUpdatedMs = meta.updatedAt;

  const ensureRun = (
    userMsgId: MessageId,
    requestedAtMs: number,
  ): { readonly runId: RunId; readonly providerTurnId: ProviderTurnId } => {
    currentRunOrdinal += 1;
    const runId = RunId.make(`run_${meta.threadId}_${currentRunOrdinal}`);
    const attemptId = RunAttemptId.make(`att_${meta.threadId}_${currentRunOrdinal}`);
    const providerTurnId = ProviderTurnId.make(`pturn_${meta.threadId}_${currentRunOrdinal}`);
    const rootNodeId = NodeId.make(`node_${meta.threadId}_${currentRunOrdinal}`);
    const reqUtc = toUtc(requestedAtMs);
    runs.push({
      id: runId,
      threadId,
      ordinal: currentRunOrdinal,
      providerInstanceId,
      modelSelection,
      providerThreadId,
      userMessageId: userMsgId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "completed",
      requestedAt: reqUtc,
      startedAt: reqUtc,
      completedAt: reqUtc,
      checkpointId: null,
      contextHandoffId: null,
    });
    attempts.push({
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId,
      providerThreadId,
      providerTurnId,
      reason: "initial",
      status: "completed",
      startedAt: reqUtc,
      completedAt: reqUtc,
    });
    providerTurns.push({
      id: providerTurnId,
      providerThreadId,
      nodeId: rootNodeId,
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: currentRunOrdinal,
      status: "completed",
      startedAt: reqUtc,
      completedAt: reqUtc,
      model: modelSlug,
    });
    currentRunId = runId;
    currentProviderTurnId = providerTurnId;
    currentRunIndex = runs.length - 1;
    return { runId, providerTurnId };
  };

  for (const entry of entries) {
    const firstMsg = entry.model?.[0];
    const entryTs =
      firstMsg &&
      "timestamp" in firstMsg &&
      typeof firstMsg.timestamp === "number" &&
      firstMsg.timestamp > 0
        ? firstMsg.timestamp
        : nowMs;
    if (entryTs > latestUpdatedMs) latestUpdatedMs = entryTs;
    const entryUtc = toUtc(entryTs);

    if (UserEntry.is(entry) && entry.model) {
      const userModelMsg = entry.model.find((m) => m.role === "user") as UserMessage | undefined;
      if (!userModelMsg) continue;
      const rawPromptText = extractUserText(userModelMsg);
      const text = meta.userDisplayTextByPrompt?.get(rawPromptText) ?? rawPromptText;
      const context = meta.userContextByPrompt?.get(rawPromptText);
      const clientMessageId = meta.userMessageIds?.[userEntryIndex]?.trim();
      userEntryIndex += 1;
      const messageId = MessageId.make(clientMessageId || `msg_u_${entry.id}`);
      const { runId, providerTurnId } = ensureRun(messageId, entryTs);
      const nodeId = NodeId.make(`node_u_${entry.id}`);
      latestUserMessageAt = entryUtc;
      latestUserAuthoredMessageAt = entryUtc;

      messages.push({
        createdBy,
        creationSource,
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text,
        ...(context !== undefined ? { context } : {}),
        attachments: [],
        streaming: false,
        createdAt: entryUtc,
        updatedAt: entryUtc,
      });

      turnItems.push({
        id: TurnItemId.make(`item_u_${entry.id}`),
        threadId,
        runId,
        nodeId,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: turnItems.length,
        status: "completed",
        title: null,
        startedAt: entryUtc,
        completedAt: entryUtc,
        updatedAt: entryUtc,
        createdBy,
        creationSource,
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text,
        ...(context !== undefined ? { context } : {}),
        attachments: [],
      });
      continue;
    }

    if (AssistantEntry.is(entry) && entry.model) {
      const asstMsg = entry.model.find((m) => m.role === "assistant") as
        | AssistantMessage
        | undefined;
      if (!asstMsg) continue;
      const runInfo =
        currentRunId && currentProviderTurnId
          ? { runId: currentRunId, providerTurnId: currentProviderTurnId }
          : ensureRun(MessageId.make(`msg_sys_${entry.id}`), entryTs);
      const { runId, providerTurnId } = runInfo;
      const parts = extractAssistantParts(asstMsg);

      if (parts.thinking.trim()) {
        turnItems.push({
          id: TurnItemId.make(`item_r_${entry.id}`),
          threadId,
          runId,
          nodeId: NodeId.make(`node_r_${entry.id}`),
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: turnItems.length,
          status: "completed",
          title: "Reasoning",
          startedAt: entryUtc,
          completedAt: entryUtc,
          updatedAt: entryUtc,
          type: "reasoning",
          text: parts.thinking,
          streaming: false,
        });
      }

      if (parts.text.length > 0) {
        const messageId = MessageId.make(`msg_a_${entry.id}`);
        const nodeId = NodeId.make(`node_a_${entry.id}`);
        messages.push({
          createdBy: "agent",
          creationSource,
          id: messageId,
          threadId,
          runId,
          nodeId,
          role: "assistant",
          text: parts.text,
          attachments: [],
          streaming: false,
          createdAt: entryUtc,
          updatedAt: entryUtc,
        });
        turnItems.push({
          id: TurnItemId.make(`item_a_${entry.id}`),
          threadId,
          runId,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: turnItems.length,
          status: "completed",
          title: null,
          startedAt: entryUtc,
          completedAt: entryUtc,
          updatedAt: entryUtc,
          type: "assistant_message",
          phase: parts.toolCalls.length > 0 ? "commentary" : "final_answer",
          messageId,
          text: parts.text,
          streaming: false,
        });
      }

      for (const tc of parts.toolCalls) {
        const result = toolResultsByCallId.get(tc.id);
        const liveSlot = live?.tools?.find((slot) => slot.callId === tc.id);
        const doneAt = result ? toUtc(result.timestamp) : null;
        const itemStatus: OrchestrationV2TurnItem["status"] = result
          ? result.isError
            ? "failed"
            : "completed"
          : liveSlot?.status === "running"
            ? "running"
            : liveSlot?.status === "pending"
              ? "pending"
              : "running";
        const outputText = result?.text ?? liveSlot?.output;
        turnItems.push(
          buildToolTurnItem({
            itemId: `item_tc_${entry.id}_${tc.id}`,
            threadId,
            runId,
            nodeId: NodeId.make(`node_tc_${tc.id}`),
            providerThreadId,
            providerTurnId,
            ordinal: turnItems.length,
            call: tc,
            status: itemStatus,
            ...(outputText !== undefined ? { outputText } : {}),
            isError: result?.isError ?? false,
            details:
              result?.details ??
              (liveSlot?.details &&
              typeof liveSlot.details === "object" &&
              !Array.isArray(liveSlot.details)
                ? (liveSlot.details as Record<string, unknown>)
                : null),
            startedAt: entryUtc,
            completedAt: doneAt,
            updatedAt: doneAt ?? toUtc(nowMs),
          }),
        );
      }

      if (currentRunIndex >= 0 && runs[currentRunIndex]) {
        const prevRun = runs[currentRunIndex]!;
        runs[currentRunIndex] = {
          ...prevRun,
          completedAt: entryUtc,
        };
        if (attempts[currentRunIndex]) {
          attempts[currentRunIndex] = {
            ...attempts[currentRunIndex]!,
            completedAt: entryUtc,
          };
        }
        if (providerTurns[currentRunIndex]) {
          providerTurns[currentRunIndex] = {
            ...providerTurns[currentRunIndex]!,
            completedAt: entryUtc,
          };
        }
      }
    }
  }

  // Overlay in-flight streaming response & failure state from `pi.live`
  const isLiveBusy = Boolean(live?.run);
  let lastError: string | null = null;
  if (isLiveBusy && currentRunIndex >= 0 && runs[currentRunIndex]) {
    const prevRun = runs[currentRunIndex]!;
    const activeTurnId = providerTurns[currentRunIndex]?.id ?? null;
    runs[currentRunIndex] = {
      ...prevRun,
      status: "running",
      completedAt: null,
    };
    if (attempts[currentRunIndex]) {
      attempts[currentRunIndex] = {
        ...attempts[currentRunIndex]!,
        status: "running",
        completedAt: null,
      };
    }
    if (providerTurns[currentRunIndex]) {
      providerTurns[currentRunIndex] = {
        ...providerTurns[currentRunIndex]!,
        status: "running",
        completedAt: null,
      };
    }

    const partial = live?.generation?.message as AssistantMessage | undefined;
    if (partial) {
      const parts = extractAssistantParts(partial);
      const liveUtc = toUtc(nowMs);
      if (parts.thinking.trim()) {
        turnItems.push({
          id: TurnItemId.make(`item_live_r_${prevRun.id}`),
          threadId,
          runId: prevRun.id,
          nodeId: NodeId.make(`node_live_r_${prevRun.id}`),
          providerThreadId,
          providerTurnId: activeTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: turnItems.length,
          status: "running",
          title: "Reasoning",
          startedAt: prevRun.startedAt ?? liveUtc,
          completedAt: null,
          updatedAt: liveUtc,
          type: "reasoning",
          text: parts.thinking,
          streaming: true,
        });
      }
      if (parts.text.length > 0) {
        const msgId = MessageId.make(`msg_live_a_${prevRun.id}`);
        const nodeId = NodeId.make(`node_live_a_${prevRun.id}`);
        messages.push({
          createdBy: "agent",
          creationSource,
          id: msgId,
          threadId,
          runId: prevRun.id,
          nodeId,
          role: "assistant",
          text: parts.text,
          attachments: [],
          streaming: true,
          createdAt: prevRun.startedAt ?? liveUtc,
          updatedAt: liveUtc,
        });
        turnItems.push({
          id: TurnItemId.make(`item_live_a_${prevRun.id}`),
          threadId,
          runId: prevRun.id,
          nodeId,
          providerThreadId,
          providerTurnId: activeTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: turnItems.length,
          status: "running",
          title: null,
          startedAt: prevRun.startedAt ?? liveUtc,
          completedAt: null,
          updatedAt: liveUtc,
          type: "assistant_message",
          phase: "partial_answer",
          messageId: msgId,
          text: parts.text,
          streaming: true,
        });
      }
    }
  } else if (live?.runFailure && currentRunIndex >= 0 && runs[currentRunIndex]) {
    const prevRun = runs[currentRunIndex]!;
    const activeTurnId = providerTurns[currentRunIndex]?.id ?? null;
    const reason = live.runFailure.reason;
    const isAborted = reason === "aborted";
    const terminalStatus = isAborted ? ("interrupted" as const) : ("failed" as const);
    const failedUtc = toUtc(nowMs);
    lastError = live.runFailure.detail || `Run ended (${reason})`;
    runs[currentRunIndex] = {
      ...prevRun,
      status: terminalStatus,
      completedAt: failedUtc,
    };
    if (attempts[currentRunIndex]) {
      attempts[currentRunIndex] = {
        ...attempts[currentRunIndex]!,
        status: terminalStatus,
        completedAt: failedUtc,
      };
    }
    if (providerTurns[currentRunIndex]) {
      providerTurns[currentRunIndex] = {
        ...providerTurns[currentRunIndex]!,
        status: terminalStatus,
        completedAt: failedUtc,
      };
    }
    if (!isAborted && lastError) {
      turnItems.push({
        id: TurnItemId.make(`item_err_${prevRun.id}`),
        threadId,
        runId: prevRun.id,
        nodeId: NodeId.make(`node_err_${prevRun.id}`),
        providerThreadId,
        providerTurnId: activeTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: turnItems.length,
        status: "failed",
        title: "Error",
        startedAt: prevRun.startedAt ?? failedUtc,
        completedAt: failedUtc,
        updatedAt: failedUtc,
        type: "error",
        failure: {
          class: "provider_error",
          message: lastError.slice(0, 4_000),
          retryable: true,
          code: reason,
        },
      });
    }
  }

  const visibleTurnItems: Array<OrchestrationV2ProjectedTurnItem> = turnItems.map(
    (item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    }),
  );

  const updatedUtc = toUtc(latestUpdatedMs);
  const createdUtc = toUtc(meta.createdAt);
  const lineage = {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: threadId,
  };

  const providerSession: OrchestrationV2ProviderSession = {
    id: providerSessionId,
    driver: providerDriver,
    providerInstanceId,
    status: isLiveBusy ? "running" : "ready",
    cwd: meta.workspaceDir?.trim() || "/workspace/scratch",
    model: modelSlug,
    capabilities: DURABLE_PI_PROVIDER_CAPABILITIES,
    extensionStatuses: [],
    createdAt: createdUtc,
    updatedAt: updatedUtc,
    lastError,
  };

  const providerThread: OrchestrationV2ProviderThread = {
    id: providerThreadId,
    driver: providerDriver,
    providerInstanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: isLiveBusy ? "active" : "idle",
    firstRunOrdinal: runs.length > 0 ? 1 : null,
    lastRunOrdinal: runs.length > 0 ? runs.length : null,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: null,
    nativeMetadata: null,
    goal: null,
    createdAt: createdUtc,
    updatedAt: updatedUtc,
  };

  const appThread: OrchestrationV2AppThread = {
    createdBy,
    creationSource,
    id: threadId,
    projectId,
    title: meta.title.trim() || "New thread",
    providerInstanceId,
    modelSelection,
    runtimeMode: meta.runtimeMode,
    interactionMode: meta.interactionMode,
    branch: meta.branch,
    worktreePath: meta.worktreePath,
    activeProviderThreadId: providerThreadId,
    lineage,
    forkedFrom: null,
    createdAt: createdUtc,
    updatedAt: updatedUtc,
    archivedAt: meta.archivedAt ? toUtc(meta.archivedAt) : null,
    settledOverride: meta.settledOverride,
    settledAt: meta.settledAt ? toUtc(meta.settledAt) : null,
    ...(meta.pinnedAt ? { pinnedAt: toUtc(meta.pinnedAt) } : {}),
    ...(meta.persistentIdentity !== undefined
      ? { persistentIdentity: meta.persistentIdentity }
      : {}),
    lastVisitedAt: meta.lastVisitedAt ? toUtc(meta.lastVisitedAt) : null,
    deletedAt: meta.deletedAt ? toUtc(meta.deletedAt) : null,
  };

  const projection: OrchestrationV2ThreadProjection = {
    thread: appThread,
    runs,
    attempts,
    nodes: [],
    subagents: [],
    providerSessions: [providerSession],
    providerThreads: [providerThread],
    providerTurns,
    runtimeRequests: [],
    messages,
    plans: [],
    turnItems,
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    ...(meta.nextTurnMessages !== undefined
      ? { nextTurnMessages: [...meta.nextTurnMessages] }
      : {}),
    visibleTurnItems,
    updatedAt: updatedUtc,
  };

  const latestRun = runs.at(-1) ?? null;
  const activeRun = isLiveBusy ? latestRun : null;
  const latestMsg = messages.at(-1) ?? null;

  const shell: OrchestrationV2ThreadShell = {
    createdBy,
    creationSource,
    id: threadId,
    projectId,
    title: appThread.title,
    providerInstanceId,
    modelSelection,
    runtimeMode: meta.runtimeMode,
    interactionMode: meta.interactionMode,
    branch: meta.branch,
    worktreePath: meta.worktreePath,
    lineage,
    forkedFrom: null,
    activeProviderThreadId: providerThreadId,
    latestRunId: latestRun?.id ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    activeRunId: activeRun?.id ?? null,
    ...(activeRun
      ? {
          activityRunStartedAt: activeRun.startedAt ?? activeRun.requestedAt,
          activityRunStatus: "running" as const,
        }
      : { activityRunStartedAt: null, activityRunStatus: null }),
    status: activeRun ? "running" : (latestRun?.status ?? "idle"),
    lastError,
    pendingRuntimeRequest: null,
    latestVisibleMessage: latestMsg
      ? {
          id: latestMsg.id,
          role: latestMsg.role,
          text: latestMsg.text.slice(0, 400),
          updatedAt: latestMsg.updatedAt,
        }
      : null,
    latestUserMessageAt,
    latestUserAuthoredMessageAt,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [providerInstanceId],
    itemCount: turnItems.length,
    visibleItemCount: visibleTurnItems.length,
    createdAt: createdUtc,
    updatedAt: updatedUtc,
    archivedAt: appThread.archivedAt,
    deletedAt: appThread.deletedAt,
    settledOverride: appThread.settledOverride,
    settledAt: appThread.settledAt,
    ...(appThread.pinnedAt ? { pinnedAt: appThread.pinnedAt } : {}),
    ...(appThread.persistentIdentity !== undefined
      ? { persistentIdentity: appThread.persistentIdentity }
      : {}),
  };

  return {
    projection,
    shell,
    encodedProjection: encodeThreadProjection(projection) as Record<string, unknown>,
    encodedShell: encodeThreadShell(shell) as Record<string, unknown>,
  };
}

export function extractLiveStateFromView(
  view: ConversationView | null | undefined,
): LiveState | null {
  if (!view?.docs) return null;
  const docKey =
    typeof (LiveDoc as unknown as { kind?: string }).kind === "string"
      ? (LiveDoc as unknown as { kind: string }).kind
      : "pi.live";
  const raw = view.docs[docKey] ?? view.docs["pi.live"];
  if (!raw || typeof raw !== "object") return null;
  return raw as LiveState;
}

export function makeCommandId(): CommandId {
  return CommandId.make(`cmd_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`);
}

const VALID_RUNTIME_MODES = new Set<RuntimeMode>([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);

const VALID_INTERACTION_MODES = new Set<ProviderInteractionMode>(["plan", "default"]);

export function authorizeDurablePiDistributedMutation(input: {
  readonly callerScope: Record<string, unknown> | undefined;
  readonly targetRuntimeMode: RuntimeMode;
  readonly targetInteractionMode: ProviderInteractionMode;
  readonly ownerOnly?: boolean;
}): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly error: string } {
  const scope = input.callerScope;
  if (!scope || typeof scope !== "object") {
    return {
      ok: false,
      code: "capability_denied",
      error: "Valid callerScope is required for distributed MCP mutations.",
    };
  }
  const caps = Array.isArray(scope.capabilities) ? scope.capabilities : [];
  if (!caps.includes("orchestration")) {
    return {
      ok: false,
      code: "capability_denied",
      error: "This MCP credential does not grant orchestration capabilities.",
    };
  }
  const client =
    scope.client && typeof scope.client === "object"
      ? (scope.client as Record<string, unknown>)
      : null;
  if (!client) {
    return {
      ok: false,
      code: "capability_denied",
      error: "Valid caller authority is required for distributed MCP mutations.",
    };
  }
  if (client.access === "read-only") {
    return {
      ok: false,
      code: "capability_denied",
      error: "This MCP client was approved for read-only access.",
    };
  }
  if (client.linked === true && client.access !== "full-access") {
    return {
      ok: false,
      code: "capability_denied",
      error: "A fenced linked caller cannot mutate this Durable Pi thread.",
    };
  }
  const narrowed =
    client.narrowedTo && typeof client.narrowedTo === "object"
      ? (client.narrowedTo as Record<string, unknown>)
      : null;
  const grantAccess = client.access;
  const rawInteraction = narrowed?.interactionMode ?? "default";
  if (
    typeof grantAccess !== "string" ||
    !VALID_RUNTIME_MODES.has(grantAccess as RuntimeMode) ||
    typeof rawInteraction !== "string" ||
    !VALID_INTERACTION_MODES.has(rawInteraction as ProviderInteractionMode)
  ) {
    return {
      ok: false,
      code: "capability_denied",
      error: "Caller authority modes are invalid.",
    };
  }
  let callerRuntimeMode = grantAccess as RuntimeMode;
  if (narrowed?.runtimeMode !== undefined) {
    if (
      typeof narrowed.runtimeMode !== "string" ||
      !VALID_RUNTIME_MODES.has(narrowed.runtimeMode as RuntimeMode)
    ) {
      return {
        ok: false,
        code: "capability_denied",
        error: "Caller authority modes are invalid.",
      };
    }
    const narrowedRuntime = narrowed.runtimeMode as RuntimeMode;
    // Never allow narrowedTo to escalate past the approved client grant.
    if (isRuntimeModeAbove(callerRuntimeMode, narrowedRuntime)) {
      callerRuntimeMode = narrowedRuntime;
    }
  }
  const callerInteractionMode = rawInteraction as ProviderInteractionMode;
  if (input.ownerOnly === true) {
    if (callerRuntimeMode !== "full-access" || callerInteractionMode !== "default") {
      return {
        ok: false,
        code: "capability_denied",
        error: "Only a full-access unlinked caller can rename a persistent agent thread.",
      };
    }
    return { ok: true };
  }
  if (isRuntimeModeAbove(input.targetRuntimeMode, callerRuntimeMode)) {
    return {
      ok: false,
      code: "runtime_mode_escalation_denied",
      error: `Target thread runs in ${input.targetRuntimeMode} mode, above caller's ${callerRuntimeMode} limit.`,
    };
  }
  if (callerInteractionMode === "plan" && input.targetInteractionMode !== "plan") {
    return {
      ok: false,
      code: "interaction_mode_escalation_denied",
      error: `Target thread runs in ${input.targetInteractionMode} interaction mode, above caller's plan limit.`,
    };
  }
  return { ok: true };
}

function summarizeTurnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "command_execution":
      return item.output ?? item.input ?? null;
    case "dynamic_tool":
      return typeof item.output === "string" ? item.output : null;
    case "error":
      return "text" in item && typeof item.text === "string" ? item.text : (item.title ?? null);
    default:
      return null;
  }
}

export function buildDurablePiMcpThreadReadResult(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly shell: OrchestrationV2ThreadShell;
  readonly rpcInput?: Record<string, unknown>;
}): Record<string, unknown> {
  const { projection, shell } = input;
  const view = input.rpcInput?.view === "activity" ? "activity" : "messages";
  const maxChars =
    typeof input.rpcInput?.maxCharsPerItem === "number" && input.rpcInput.maxCharsPerItem > 0
      ? Math.min(20_000, Math.floor(input.rpcInput.maxCharsPerItem))
      : 4_000;
  const limit =
    typeof input.rpcInput?.limit === "number" && input.rpcInput.limit > 0
      ? Math.min(100, Math.floor(input.rpcInput.limit))
      : 50;
  const runLimit =
    typeof input.rpcInput?.runLimit === "number" && input.rpcInput.runLimit > 0
      ? Math.min(50, Math.floor(input.rpcInput.runLimit))
      : 10;

  const filteredItems =
    view === "messages"
      ? projection.turnItems.filter(
          (item) => item.type === "user_message" || item.type === "assistant_message",
        )
      : projection.turnItems;

  const indexed = filteredItems.map((item, position) => ({ item, position }));
  const afterPos =
    typeof input.rpcInput?.afterPosition === "number" ? input.rpcInput.afterPosition : undefined;
  const beforePos =
    typeof input.rpcInput?.beforePosition === "number" ? input.rpcInput.beforePosition : undefined;
  let windowed = indexed;
  if (afterPos !== undefined) {
    windowed = windowed.filter((entry) => entry.position > afterPos);
  }
  if (beforePos !== undefined) {
    windowed = windowed.filter((entry) => entry.position < beforePos);
  }
  const hasMore = windowed.length > limit;
  const page =
    afterPos !== undefined
      ? windowed.slice(0, limit)
      : windowed.slice(Math.max(0, windowed.length - limit));

  const items = page.map(({ item, position }) => {
    const rawText = summarizeTurnItemText(item);
    const textTruncated = rawText !== null && rawText.length > maxChars;
    const text = rawText === null ? null : textTruncated ? rawText.slice(0, maxChars) : rawText;
    return {
      position,
      visibility: "local" as const,
      sourceThreadId: projection.thread.id,
      itemId: item.id,
      runId: item.runId,
      messageId:
        item.type === "user_message" || item.type === "assistant_message" ? item.messageId : null,
      createdBy: "createdBy" in item ? (item.createdBy ?? null) : null,
      creationSource: "creationSource" in item ? (item.creationSource ?? null) : null,
      type: item.type,
      status: item.status,
      title: item.title,
      text,
      textTruncated,
      updatedAt: DateTime.formatIso(item.updatedAt),
    };
  });

  const recentRuns = projection.runs.slice(-runLimit).map((run) => ({
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.providerInstanceId,
    model: run.modelSelection.model,
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt ? DateTime.formatIso(run.startedAt) : null,
    completedAt: run.completedAt ? DateTime.formatIso(run.completedAt) : null,
  }));

  const threadDetail = {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: shell.status,
    latestRunId: shell.latestRunId,
    activeRunId: shell.activeRunId,
    providerInstanceId: shell.providerInstanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: null,
    titleRegeneration: null,
    branch: shell.branch,
    worktreePath: shell.worktreePath,
    parentThreadId: null,
    relationshipToParent: null,
    runCount: projection.runs.length,
    itemCount: shell.itemCount,
    pendingRequestCount: 0,
    archived: shell.archivedAt !== null,
    settled: shell.settledAt !== null,
    settledAt: shell.settledAt ? DateTime.formatIso(shell.settledAt) : null,
    snoozed: false,
    snoozedUntil: null,
    pinned: shell.pinnedAt != null,
    persistentIdentity: shell.persistentIdentity ?? null,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };

  const firstPos = page[0]?.position;
  const lastPos = page.at(-1)?.position;
  const earlierPosition = firstPos !== undefined && firstPos > 0 ? firstPos : null;
  const nextPosition = lastPos !== undefined ? lastPos : null;

  return encodeDurablePiMcpThreadReadResult({
    thread: threadDetail,
    recentRuns,
    items,
    nextPosition,
    hasMore,
    earlierPosition,
  }) as Record<string, unknown>;
}
