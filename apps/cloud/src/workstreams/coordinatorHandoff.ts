import { WORKSTREAM_WATCH_PREFIX } from "@t3tools/contracts/dockyardProtocol";
import type {
  WorkstreamCoordinatorCheckpoint,
  WorkstreamCoordinatorHandoffMessage,
} from "@t3tools/contracts/workstreams";

const MAX_CHECKPOINT_SUMMARY_CHARS = 2_000;
const MAX_CHECKPOINT_FOCUS_CHARS = 400;
const MAX_CHECKPOINT_LIST_ITEMS = 10;
const MAX_CHECKPOINT_LIST_ITEM_CHARS = 300;
const MAX_HANDOFF_MESSAGES = 6;
const MAX_HANDOFF_MESSAGE_CHARS = 600;
const MAX_HANDOFF_TOTAL_CHARS = 3_600;

function clip(value: string, maxChars: number): string {
  const trimmed = value.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

function sanitizeStringList(raw: unknown): ReadonlyArray<string> {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = clip(item, MAX_CHECKPOINT_LIST_ITEM_CHARS);
    if (!cleaned) continue;
    out.push(cleaned);
    if (out.length >= MAX_CHECKPOINT_LIST_ITEMS) break;
  }
  return out;
}

export function sanitizeCoordinatorCheckpoint(
  raw: unknown,
  threadId: string | null,
  now: number,
): WorkstreamCoordinatorCheckpoint | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.summary !== "string") return null;
  const summary = clip(record.summary, MAX_CHECKPOINT_SUMMARY_CHARS);
  if (!summary) return null;
  const currentFocus =
    typeof record.currentFocus === "string" && record.currentFocus.trim().length > 0
      ? clip(record.currentFocus, MAX_CHECKPOINT_FOCUS_CHARS)
      : null;
  return {
    summary,
    currentFocus,
    nextSteps: sanitizeStringList(record.nextSteps),
    openQuestions: sanitizeStringList(record.openQuestions),
    updatedAt:
      typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
        ? record.updatedAt
        : now,
    updatedByThreadId:
      typeof record.updatedByThreadId === "string" && record.updatedByThreadId.trim()
        ? record.updatedByThreadId.trim()
        : threadId,
  };
}

/**
 * Extracts a bounded tail of user/assistant messages from a synced cloud thread projection
 * (`MachineDO.history("thread:<id>")`), readable even when the owning machine is offline.
 */
export function extractRecentMessagesFromHistory(
  buffer: ArrayBuffer | null,
): ReadonlyArray<WorkstreamCoordinatorHandoffMessage> {
  if (!buffer || buffer.byteLength === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(buffer));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const rawMessages = (parsed as { readonly messages?: unknown }).messages;
  if (!Array.isArray(rawMessages)) return [];

  const candidates: WorkstreamCoordinatorHandoffMessage[] = [];
  for (const entry of rawMessages) {
    if (!entry || typeof entry !== "object") continue;
    const msg = entry as {
      readonly role?: unknown;
      readonly text?: unknown;
      readonly createdAt?: unknown;
    };
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    if (typeof msg.text !== "string") continue;
    const text = clip(msg.text, MAX_HANDOFF_MESSAGE_CHARS);
    if (!text) continue;
    candidates.push({
      role: msg.role,
      text,
      createdAt: typeof msg.createdAt === "string" ? msg.createdAt : null,
    });
  }

  const tail = candidates.slice(-MAX_HANDOFF_MESSAGES);
  const bounded: WorkstreamCoordinatorHandoffMessage[] = [];
  let totalChars = 0;
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const msg = tail[i]!;
    if (bounded.length > 0 && totalChars + msg.text.length > MAX_HANDOFF_TOTAL_CHARS) break;
    bounded.push(msg);
    totalChars += msg.text.length;
  }
  return bounded.reverse();
}

const WATCH_DELIVERY_SEQ_TAIL_RE = /^([^:]+):.*:seq:(\d+)$/;

export function parseWatchDeliverySeq(
  deliveryId: string,
): { readonly workstreamId: string; readonly maxSeq: number } | null {
  if (!deliveryId.startsWith(WORKSTREAM_WATCH_PREFIX)) return null;
  const match = WATCH_DELIVERY_SEQ_TAIL_RE.exec(deliveryId.slice(WORKSTREAM_WATCH_PREFIX.length));
  if (!match?.[1] || !match[2]) return null;
  const maxSeq = Number(match[2]);
  if (!Number.isFinite(maxSeq) || maxSeq <= 0) return null;
  return { workstreamId: match[1], maxSeq };
}
