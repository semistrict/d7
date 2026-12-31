import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

import { formatThreadLink } from "./threadLinks.ts";

export interface WorkstreamWakeChangeSummary {
  readonly topic: string;
  readonly eventType?: string | undefined;
  readonly seq?: number | undefined;
  readonly summary?: string | undefined;
  readonly threadId?: string | undefined;
  readonly failed?: boolean | undefined;
}

const USER_TURN_ITEM_MESSAGE_PREFIX = "turn-item:message:";

const WORKSTREAM_TOPIC_LABELS: Readonly<Record<string, string>> = {
  "task.created": "Task created",
  "task.updated": "Task updated",
  "task.completed": "Task completed",
  "task.moved_in": "Task moved in",
  "task.moved_out": "Task moved out",
  "task.deleted": "Task deleted",
  "check.created": "Check created",
  "check.updated": "Check updated",
  "check.moved_in": "Check moved in",
  "check.moved_out": "Check moved out",
  "check.deleted": "Check deleted",
  "note.created": "Note added",
  "note.updated": "Note updated",
  "note.moved_in": "Note moved in",
  "note.moved_out": "Note moved out",
  "note.deleted": "Note deleted",
  "thread.linked": "Thread linked",
  "thread.unlinked": "Thread unlinked",
  "thread.status_changed": "Thread status changed",
  "thread.recap_updated": "Thread recap updated",
  "workstream.updated": "Workstream updated",
  "workstream.participants_updated": "Participants updated",
};

function formatWorkstreamChangeLine(change: WorkstreamWakeChangeSummary): string {
  const seqSuffix = change.seq !== undefined ? ` (#${change.seq})` : "";
  const summary = change.summary?.trim();
  if (summary) {
    return `- ${summary}${seqSuffix}`;
  }
  const eventLabel = change.eventType ? WORKSTREAM_TOPIC_LABELS[change.eventType] : undefined;
  if (change.threadId) {
    const threadLink = formatThreadLink({
      environmentId: null,
      threadId: ThreadId.make(change.threadId),
    });
    const topicText = change.topic.replaceAll("_", " ");
    const qualifier =
      eventLabel && eventLabel.toLowerCase() !== topicText.toLowerCase()
        ? ` (${eventLabel.toLowerCase()})`
        : "";
    return `- ${threadLink}: ${topicText}${qualifier}${seqSuffix}`;
  }
  const label = eventLabel ?? change.topic.replaceAll("_", " ");
  return `- ${label}${seqSuffix}`;
}

export function formatWorkstreamWakeDetail(input: {
  readonly workstreamId?: string | undefined;
  readonly changes: ReadonlyArray<WorkstreamWakeChangeSummary>;
  readonly outstandingLaunches?: number | undefined;
}): string {
  const lines: Array<string> = [];
  if (input.workstreamId) {
    lines.push(`Workstream \`${input.workstreamId}\``);
  }
  for (const change of input.changes) {
    lines.push(formatWorkstreamChangeLine(change));
  }
  if (input.outstandingLaunches !== undefined && input.outstandingLaunches > 0) {
    lines.push(`Outstanding launches: ${input.outstandingLaunches}`);
  }
  return lines.join("\n");
}

function parseLegacyWorkstreamWakeText(text: string): string | null {
  if (!text.startsWith("D7 workstream update.")) return null;
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const workstreamMatch = /with workstreamId ("(?:\\.|[^"\\])*")/.exec(firstLine);
  let workstreamId: string | undefined;
  if (workstreamMatch?.[1]) {
    try {
      const parsed = JSON.parse(workstreamMatch[1]) as unknown;
      if (typeof parsed === "string") workstreamId = parsed;
    } catch {
      // Ignore malformed id
    }
  }
  const changesIdx = firstLine.indexOf("Changes: ");
  let changes: Array<WorkstreamWakeChangeSummary> = [];
  if (changesIdx !== -1) {
    const raw = firstLine.slice(changesIdx + "Changes: ".length).replace(/\.$/, "");
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        changes = parsed.flatMap((entry) => {
          if (typeof entry !== "object" || entry === null) return [];
          const record = entry as Record<string, unknown>;
          if (typeof record.topic !== "string") return [];
          return [
            {
              topic: record.topic,
              ...(typeof record.eventType === "string" ? { eventType: record.eventType } : {}),
              ...(typeof record.seq === "number" ? { seq: record.seq } : {}),
              ...(typeof record.summary === "string" ? { summary: record.summary } : {}),
              ...(typeof record.threadId === "string" ? { threadId: record.threadId } : {}),
              ...(record.failed === true ? { failed: true } : {}),
            },
          ];
        });
      }
    } catch {
      // Fall back to raw text below if Changes JSON cannot be parsed.
      return null;
    }
  }
  const launchesMatch = /Outstanding launches here: (\d+)\./.exec(text);
  const outstandingLaunches = launchesMatch?.[1]
    ? Number.parseInt(launchesMatch[1], 10)
    : undefined;
  const formatted = formatWorkstreamWakeDetail({
    workstreamId,
    changes,
    outstandingLaunches: Number.isFinite(outstandingLaunches) ? outstandingLaunches : undefined,
  });
  return formatted.length > 0 ? formatted : null;
}

const LEGACY_CLOSING_PREFIXES = [
  "Active thread watches stay on;",
  "No thread watches remain active.",
  "Inspect the updated pull request checks, reviews, or state",
  "A merged or closed PR can settle this thread",
  "Keep watching",
  "T3 Code is still watching",
  "T3 Code stopped watching after",
] as const;

export function formatLegacyNotificationDetail(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const workstream = parseLegacyWorkstreamWakeText(trimmed);
  if (workstream !== null) return workstream;

  const lines = trimmed.split(/\r?\n/);
  while (lines.length > 0) {
    const last = lines[lines.length - 1]!.trim();
    if (last.length === 0 || LEGACY_CLOSING_PREFIXES.some((prefix) => last.startsWith(prefix))) {
      lines.pop();
    } else {
      break;
    }
  }
  const cleaned = lines.join("\n").trim();
  return cleaned.length > 0 ? cleaned : trimmed;
}

export function legacyNotificationMessageId(item: OrchestrationV2TurnItem): MessageId | null {
  if (
    item.type !== "notification" ||
    item.detail?.trim() ||
    (item.source.kind !== "system" && item.source.kind !== "monitor") ||
    !item.id.startsWith(USER_TURN_ITEM_MESSAGE_PREFIX)
  ) {
    return null;
  }
  const rawId = item.id.slice(USER_TURN_ITEM_MESSAGE_PREFIX.length);
  return rawId.length > 0 ? MessageId.make(rawId) : null;
}

export function hydrateLegacyNotificationDetail(
  item: OrchestrationV2TurnItem,
  messageText: (id: MessageId) => string | undefined,
): OrchestrationV2TurnItem {
  const messageId = legacyNotificationMessageId(item);
  if (messageId === null || item.type !== "notification") return item;
  const raw = messageText(messageId);
  if (!raw) return item;
  const detail = formatLegacyNotificationDetail(raw);
  if (!detail || detail === item.summary) return item;
  return { ...item, detail };
}

export function hydrateSnapshotNotificationDetails(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  let messages: Map<MessageId, string> | undefined;
  const messageText = (id: MessageId) =>
    (messages ??= new Map(projection.messages.map((message) => [message.id, message.text]))).get(
      id,
    );
  const mapped = new Map<OrchestrationV2TurnItem, OrchestrationV2TurnItem>();
  let changed = false;
  const once = (item: OrchestrationV2TurnItem) => {
    let next = mapped.get(item);
    if (next === undefined) {
      next = hydrateLegacyNotificationDetail(item, messageText);
      mapped.set(item, next);
      changed ||= next !== item;
    }
    return next;
  };
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) return row;
    const item = once(row.item);
    return item === row.item ? row : { ...row, item };
  });
  const turnItems = projection.turnItems.map(once);
  return changed ? { ...projection, visibleTurnItems, turnItems } : projection;
}

export function hydrateHistoryPageNotificationDetails<
  Page extends Pick<OrchestrationV2ThreadHistoryPage, "items" | "messages">,
>(page: Page): Page {
  if (page.messages === undefined || page.messages.length === 0) return page;
  let messages: Map<MessageId, string> | undefined;
  const messageText = (id: MessageId) =>
    (messages ??= new Map(page.messages!.map((message) => [message.id, message.text]))).get(id);
  let changed = false;
  const items = page.items.map((row) => {
    const item = hydrateLegacyNotificationDetail(row.item, messageText);
    if (item === row.item) return row;
    changed = true;
    return { ...row, item };
  });
  return changed ? { ...page, items } : page;
}
