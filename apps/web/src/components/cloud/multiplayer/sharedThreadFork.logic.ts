import type {
  MessageAuthorAttribution,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import {
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadHistoryMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  THREAD_HISTORY_MAX_MESSAGES,
} from "@t3tools/contracts/orchestrationV2";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";

const MAX_MESSAGE_CHARS = 200_000;
// Leaves room for the launch in one frame through the machine tunnel.
const MAX_HISTORY_CHARS = 4 * 1024 * 1024;

type ForkSourceProjection = Pick<OrchestrationV2ThreadProjection, "visibleTurnItems" | "runs">;
type UserMessageItem = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

export interface SharedThreadFork {
  readonly history: ReadonlyArray<OrchestrationV2ThreadHistoryMessage>;
  /** The forked user message, for the new thread's composer. Null when forking from a reply. */
  readonly prompt: string | null;
}

const sameItem = (a: OrchestrationV2ProjectedTurnItem, b: OrchestrationV2ProjectedTurnItem) =>
  a.sourceItemId === b.sourceItemId && a.sourceThreadId === b.sourceThreadId;

/**
 * Every row up to and including `target`. The live view may hold only a window of the thread and
 * the synced copy may lag behind it, so the two join on a row both have. Null when rows between
 * them are missing.
 */
function rowsThrough(
  target: OrchestrationV2ProjectedTurnItem,
  live: {
    readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
    readonly whole: boolean;
  },
  synced: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> | null {
  const liveEnd = live.items.findIndex((row) => sameItem(row, target));
  if (live.whole && liveEnd !== -1) return live.items.slice(0, liveEnd + 1);
  const syncedEnd = synced.findIndex((row) => sameItem(row, target));
  if (syncedEnd !== -1) return synced.slice(0, syncedEnd + 1);
  for (let index = liveEnd - 1; index >= 0; index -= 1) {
    const joint = live.items[index]!;
    const syncedJoint = synced.findIndex((row) => sameItem(row, joint));
    if (syncedJoint !== -1) {
      return [...synced.slice(0, syncedJoint), ...live.items.slice(index, liveEnd + 1)];
    }
  }
  return null;
}

/** Context records and files stay on the owner's machine, so their references become plain names. */
const plainText = (text: string) =>
  replaceComposerContextReferences(text, (reference) => reference.label);

function userMessageContext(
  item: UserMessageItem,
  owner: MessageAuthorAttribution,
): OrchestrationMessageContext {
  const { guest, author } = item.context ?? {};
  if (guest !== undefined) {
    const { shareId: _ownerLink, ...rest } = guest;
    return { version: 1, guest: { ...rest, text: plainText(guest.text) }, records: [] };
  }
  const { text, ...writer } = author ?? owner;
  const words = plainText(text ?? "").trim();
  return { version: 1, author: words === "" ? writer : { ...writer, text: words }, records: [] };
}

function historyMessage(
  item: OrchestrationV2TurnItem,
  owner: MessageAuthorAttribution,
): OrchestrationV2ThreadHistoryMessage | null {
  if (item.type !== "user_message" && item.type !== "assistant_message") return null;
  if (item.status === "pending" || item.status === "cancelled") return null;
  const words = plainText(item.text).trim();
  const text =
    words === "" && item.type === "user_message" && item.attachments.length > 0
      ? `[${item.attachments.map((attachment) => attachment.name).join(", ")}]`
      : words;
  if (text === "") return null;
  return {
    role: item.type === "user_message" ? "user" : "assistant",
    text: text.slice(0, MAX_MESSAGE_CHARS),
    createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
    ...(item.type === "user_message" ? { context: userMessageContext(item, owner) } : {}),
  };
}

/** A `/clear` starts the conversation over; a schedule's own fresh run does not. */
function startsFresh(item: OrchestrationV2TurnItem, freshRunIds: ReadonlySet<string>): boolean {
  return (
    item.type === "user_message" &&
    item.runId !== null &&
    freshRunIds.has(item.runId) &&
    item.scheduledTaskId === undefined &&
    item.inputIntent !== "steer" &&
    item.inputIntent !== "promoted_queued_to_steer"
  );
}

/** The newest messages that fit one launch, oldest first. */
function withinBudget(
  messages: ReadonlyArray<OrchestrationV2ThreadHistoryMessage>,
): ReadonlyArray<OrchestrationV2ThreadHistoryMessage> {
  let start = messages.length;
  let chars = 0;
  while (start > 0 && messages.length - start < THREAD_HISTORY_MAX_MESSAGES) {
    chars += JSON.stringify(messages[start - 1]).length;
    if (chars > MAX_HISTORY_CHARS) break;
    start -= 1;
  }
  return messages.slice(start);
}

/**
 * The conversation a fork from `target` starts with. A fork from a reply keeps the reply; a fork
 * from a user message stops before it and hands its text back, to edit and send. Null when part
 * of the conversation before `target` is not available.
 */
export function buildSharedThreadFork(input: {
  readonly target: OrchestrationV2ProjectedTurnItem;
  readonly live: ForkSourceProjection;
  /** False while the live view holds only a window of the thread. */
  readonly liveIsWhole: boolean;
  readonly synced: ForkSourceProjection | null;
  readonly owner: MessageAuthorAttribution;
}): SharedThreadFork | null {
  const { target, live, synced, owner } = input;
  const rows = rowsThrough(
    target,
    { items: live.visibleTurnItems, whole: input.liveIsWhole },
    synced?.visibleTurnItems ?? [],
  );
  if (rows === null) return null;
  const isPrompt = target.item.type === "user_message";
  const freshRunIds = new Set(
    [...(synced?.runs ?? []), ...live.runs].flatMap((run) =>
      run.freshContext === true ? [run.id] : [],
    ),
  );
  const conversation = isPrompt ? rows.slice(0, -1) : rows;
  const start = conversation.findLastIndex((row) => startsFresh(row.item, freshRunIds));
  const history = withinBudget(
    conversation.slice(Math.max(start, 0)).flatMap((row) => historyMessage(row.item, owner) ?? []),
  );
  if (target.item.type !== "user_message") return { history, prompt: null };
  const { text } = resolveUserMessagePresentation({ ...target.item, role: "user" });
  return { history, prompt: plainText(text) };
}
