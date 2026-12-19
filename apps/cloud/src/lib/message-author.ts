import type { MessageAuthorAttribution } from "@t3tools/contracts";
import { formatPairwiseUserLabel } from "./bouncer-config.ts";

export interface MessageAuthorIdentity {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
}

const COLLABORATOR_PREFIX_RE = /^\[From [^\]]+\]:\r?\n/;

function extractStr(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

export function formatOrgMemberLabel(input: {
  readonly userId: string;
  readonly displayName?: string | null | undefined;
  readonly fallbackDisplayName?: string | null | undefined;
  readonly githubLogin?: string | null | undefined;
}): string {
  const primary = input.displayName?.trim();
  if (primary && primary !== input.userId) return primary;
  const secondary = input.fallbackDisplayName?.trim();
  if (secondary && secondary !== input.userId) return secondary;
  const login = input.githubLogin?.trim();
  if (login) return login.startsWith("@") ? login : `@${login}`;
  return formatPairwiseUserLabel(input.userId);
}

export function stripCollaboratorPrefix(text: string): string {
  return text.replace(COLLABORATOR_PREFIX_RE, "");
}

function normalizeAuthorField(
  author: MessageAuthorIdentity,
  cleanText: string,
): MessageAuthorAttribution {
  const userId = author.userId.trim().slice(0, 128) || "unknown";
  const displayName = (author.displayName.trim() || userId).slice(0, 128);
  const trimmedAvatar = author.avatarUrl?.trim() ?? "";
  const avatarUrl = trimmedAvatar.length > 0 ? trimmedAvatar.slice(0, 2048) : null;
  return {
    userId,
    displayName,
    avatarUrl,
    text: cleanText,
  };
}

function stripContextAuthor(rawContext: unknown): {
  readonly rest: Record<string, unknown>;
  readonly records: ReadonlyArray<unknown>;
} {
  if (!rawContext || typeof rawContext !== "object" || Array.isArray(rawContext)) {
    return { rest: {}, records: [] };
  }
  const copy: Record<string, unknown> = { ...(rawContext as Record<string, unknown>) };
  delete copy.author;
  const records = Array.isArray(copy.records) ? copy.records : [];
  return { rest: copy, records };
}

function stampMessageBody(
  target: Record<string, unknown>,
  author: MessageAuthorIdentity,
  includeContext: boolean,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...target };
  const rawText = typeof next.text === "string" ? next.text : "";
  const cleanText = stripCollaboratorPrefix(rawText);
  const normalizedAuthor = normalizeAuthorField(author, cleanText);

  if (cleanText.trim().length > 0) {
    next.text = `[From ${normalizedAuthor.displayName}]:\n${cleanText}`;
  }

  if (includeContext) {
    const stripped = stripContextAuthor(next.context);
    next.context = {
      ...stripped.rest,
      version: 1,
      records: stripped.records,
      author: normalizedAuthor,
    };
  } else if (next.context && typeof next.context === "object" && !Array.isArray(next.context)) {
    const stripped = stripContextAuthor(next.context);
    next.context = { ...stripped.rest, version: 1, records: stripped.records };
  }

  return next;
}

/**
 * Strips any client-spoofed `context.author`, stamps server-verified human attribution,
 * and prefixes non-empty user text with `[From <displayName>]:\n` so the LLM always knows
 * which teammate is speaking on the shared org hub.
 */
export function stampMessageAuthorOnCommand(
  command: unknown,
  author: MessageAuthorIdentity,
): unknown {
  if (!command || typeof command !== "object" || Array.isArray(command)) {
    return command;
  }
  const obj = command as Record<string, unknown>;
  const cmdType = extractStr(obj, "type");

  if (cmdType === "message.dispatch" || cmdType === "queued-run.edit") {
    return stampMessageBody(obj, author, true);
  }

  if (cmdType === "next-turn-message.enqueue" || cmdType === "next-turn-message.edit") {
    return stampMessageBody(obj, author, false);
  }

  // Also stamp `initialMessage` on `thread.create` or `orchestration.launchThread` payloads.
  if (
    obj.initialMessage &&
    typeof obj.initialMessage === "object" &&
    !Array.isArray(obj.initialMessage) &&
    (cmdType === "thread.create" || cmdType === null)
  ) {
    return {
      ...obj,
      initialMessage: stampMessageBody(obj.initialMessage as Record<string, unknown>, author, true),
    };
  }

  return command;
}
