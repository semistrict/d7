import type { OrchestrationV2NextTurnMessage } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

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
  if (messages.length === 1) {
    return `Queued context for this turn:\n${messages[0]!.text}`;
  }
  return [
    "Queued context for this turn:",
    ...messages.map((message, index) => `[${index + 1}]\n${message.text}`),
  ].join("\n\n");
}
