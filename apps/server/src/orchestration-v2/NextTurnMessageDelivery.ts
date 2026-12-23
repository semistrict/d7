import {
  type OrchestrationV2NextTurnMessage,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export const PERSISTENT_AGENT_COALESCE_KEY_PREFIX = "persistent-agent:";

export function isPersistentAgentNextTurnMessage(
  message: Pick<OrchestrationV2NextTurnMessage, "coalesceKey">,
): boolean {
  return message.coalesceKey?.startsWith(PERSISTENT_AGENT_COALESCE_KEY_PREFIX) === true;
}

export function isReservedCoalesceKey(coalesceKey: string | undefined): boolean {
  return coalesceKey !== undefined && coalesceKey.startsWith(PERSISTENT_AGENT_COALESCE_KEY_PREFIX);
}

function compareNextTurnMessages(
  left: OrchestrationV2NextTurnMessage,
  right: OrchestrationV2NextTurnMessage,
): number {
  return (
    left.position - right.position ||
    DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
    left.id.localeCompare(right.id)
  );
}

export function pendingNextTurnMessagesInOrder(
  messages: ReadonlyArray<OrchestrationV2NextTurnMessage> | undefined,
): Array<OrchestrationV2NextTurnMessage> {
  if (messages === undefined || messages.length === 0) return [];
  return messages
    .filter((message) => message.status === "pending")
    .toSorted(compareNextTurnMessages);
}

export function formatPendingNextTurnMessages(
  messages: ReadonlyArray<OrchestrationV2NextTurnMessage>,
): string {
  if (messages.length === 0) return "";
  const systemMessages = messages.filter((message) => message.createdBy === "system");
  const queuedMessages = messages.filter((message) => message.createdBy !== "system");
  const parts: Array<string> = [];
  if (systemMessages.length > 0) {
    parts.push(systemMessages.map((message) => message.text).join("\n\n"));
  }
  const formattedQueued = queuedMessages.map((message) =>
    withMessageSenderNote(message, message.text),
  );
  if (formattedQueued.length === 1) {
    parts.push(`Queued context for this turn:\n${formattedQueued[0]!}`);
  } else if (formattedQueued.length > 1) {
    parts.push(
      [
        "Queued context for this turn:",
        ...formattedQueued.map((text, index) => `[${index + 1}]\n${text}`),
      ].join("\n\n"),
    );
  }
  return parts.join("\n\n");
}
