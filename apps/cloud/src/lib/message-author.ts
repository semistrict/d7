import type { MessageAuthorAttribution } from "@t3tools/contracts";

export interface MessageAuthorIdentity {
  readonly userId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
}

export interface ThreadOwnershipContext {
  readonly ownerUserId: string | null;
  readonly ownerDisplayName: string | null;
  readonly isCollaborator: boolean;
}

const COLLABORATOR_PREFIX_RE =
  /^(?:(?:\[From [^\]]+\]|\[Collaborator message from [^\]]+\]):\r?\n)+/;

const COLLABORATOR_DISALLOWED_FIELDS: ReadonlyArray<string> = [
  "modelSelection",
  "freshContext",
  "scheduledTaskId",
  "senderThreadId",
  "linkedSender",
  "guestMessageId",
  "notification",
  "delegatedCompletion",
  "idleCompaction",
  "outputSchema",
  "createdBy",
  "creationSource",
  "titleSeed",
];

const COLLABORATOR_RUNTIME_RESPONSE_DISALLOWED_FIELDS: ReadonlyArray<string> = [
  "createdBy",
  "creationSource",
];

function extractStr(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function isSyntheticUserId(
  value: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  const trimmed = value?.trim();
  const cleanId = userId?.trim();
  if (!trimmed || !cleanId) return false;
  if (trimmed === cleanId) return true;
  if (/^(?:gh|gl):\d+$/.test(trimmed)) return true;
  return false;
}

export function formatOrgMemberLabel(input: {
  readonly userId: string;
  readonly displayName?: string | null | undefined;
  readonly username?: string | null | undefined;
  readonly fallbackDisplayName?: string | null | undefined;
  readonly githubLogin?: string | null | undefined;
}): string {
  const primary = input.displayName?.trim();
  if (primary && !isSyntheticUserId(primary, input.userId)) return primary;
  const username = input.username?.trim().replace(/^@+/, "");
  if (username && !isSyntheticUserId(username, input.userId)) return username;
  const secondary = input.fallbackDisplayName?.trim();
  if (secondary && !isSyntheticUserId(secondary, input.userId)) return secondary;
  const login = input.githubLogin?.trim();
  if (login) return login.startsWith("@") ? login : `@${login}`;
  return input.userId.trim() || "user";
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

function stripContextFields(
  rawContext: unknown,
  stripGuest: boolean,
): {
  readonly rest: Record<string, unknown>;
  readonly records: ReadonlyArray<unknown>;
} {
  if (!rawContext || typeof rawContext !== "object" || Array.isArray(rawContext)) {
    return { rest: {}, records: [] };
  }
  const copy: Record<string, unknown> = { ...(rawContext as Record<string, unknown>) };
  delete copy.author;
  if (stripGuest) {
    delete copy.guest;
  }
  const records = Array.isArray(copy.records) ? copy.records : [];
  return { rest: copy, records };
}

function formatCollaboratorPrefix(
  authorDisplayName: string,
  ownerDisplayName: string | null | undefined,
): string {
  const trimmedOwner = ownerDisplayName?.trim() ?? "";
  if (trimmedOwner) {
    // oxlint-disable-next-line t3code/no-em-dash-copy -- Model-facing collaborator framing header.
    return `[Collaborator message from ${authorDisplayName} — not the thread owner (${trimmedOwner})]:\n`;
  }
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Model-facing collaborator framing header.
  return `[Collaborator message from ${authorDisplayName} — not the thread owner]:\n`;
}

function stampMessageBody(
  target: Record<string, unknown>,
  author: MessageAuthorIdentity,
  ownership?: ThreadOwnershipContext,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...target };
  const isCollaborator = ownership?.isCollaborator === true;
  const hasStringText = typeof next.text === "string";
  const rawText = hasStringText ? (next.text as string) : "";
  const cleanText = stripCollaboratorPrefix(rawText);
  const normalizedAuthor = normalizeAuthorField(author, cleanText);
  const hasAttachments = Array.isArray(next.attachments) && next.attachments.length > 0;

  if (isCollaborator) {
    for (const field of COLLABORATOR_DISALLOWED_FIELDS) {
      delete next[field];
    }
    if (cleanText.trim().length > 0 || hasAttachments) {
      const prefix = formatCollaboratorPrefix(
        normalizedAuthor.displayName,
        ownership?.ownerDisplayName,
      );
      next.text = cleanText.trim().length > 0 ? `${prefix}${cleanText}` : prefix;
    } else if (hasStringText) {
      next.text = cleanText;
    }
  } else if (hasStringText) {
    next.text = cleanText;
  }

  const stripped = stripContextFields(next.context, isCollaborator);
  next.context = {
    ...stripped.rest,
    version: 1,
    records: stripped.records,
    author: normalizedAuthor,
  };

  return next;
}

/**
 * Strips any client-spoofed `context.author`, stamps server-verified human attribution,
 * and when a collaborator prompts a non-owned thread, strips disallowed control fields
 * and prefixes non-empty or attachment-bearing messages with a non-owner framing header.
 */
export function stampMessageAuthorOnCommand(
  command: unknown,
  author: MessageAuthorIdentity,
  ownership?: ThreadOwnershipContext,
): unknown {
  if (!command || typeof command !== "object" || Array.isArray(command)) {
    return command;
  }
  const obj = command as Record<string, unknown>;
  const cmdType = extractStr(obj, "type");

  if (cmdType === "message.dispatch" || cmdType === "queued-run.edit") {
    return stampMessageBody(obj, author, ownership);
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
      initialMessage: stampMessageBody(
        obj.initialMessage as Record<string, unknown>,
        author,
        ownership,
      ),
    };
  }

  const isCollaborator = ownership?.isCollaborator === true;
  let next: Record<string, unknown> | null = null;

  if (cmdType === "runtime-request.respond" && isCollaborator) {
    for (const field of COLLABORATOR_RUNTIME_RESPONSE_DISALLOWED_FIELDS) {
      if (field in obj) {
        next = next ?? { ...obj };
        delete next[field];
      }
    }
  }

  // Strip any spoofed `context.author` (and `context.guest` for collaborators) on other commands.
  if (obj.context && typeof obj.context === "object" && !Array.isArray(obj.context)) {
    const ctxObj = obj.context as Record<string, unknown>;
    if ("author" in ctxObj || (isCollaborator && "guest" in ctxObj)) {
      const stripped = stripContextFields(obj.context, isCollaborator);
      next = next ?? { ...obj };
      next.context = { ...stripped.rest, records: stripped.records };
    }
  }

  return next ?? command;
}

export function formatRecentTranscriptMarkdown(
  messages: ReadonlyArray<unknown>,
  maxChars = 12_000,
): string {
  if (messages.length === 0) return "";
  const sections: Array<string> = [];
  for (const raw of messages.slice(-24)) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;
    const text = typeof msg.text === "string" ? msg.text.trim() : "";
    if (!text) continue;
    const role = typeof msg.role === "string" ? msg.role : "assistant";
    const ctx =
      msg.context && typeof msg.context === "object"
        ? (msg.context as Record<string, unknown>)
        : null;
    const author =
      ctx?.author && typeof ctx.author === "object"
        ? (ctx.author as Record<string, unknown>)
        : null;
    const authorName =
      typeof author?.displayName === "string" && author.displayName.trim()
        ? author.displayName.trim()
        : null;
    const label = role === "user" ? authorName || "User" : "Assistant";
    sections.push(`### ${label}\n${text}`);
  }
  const joined = sections.join("\n\n");
  if (joined.length <= maxChars) return joined;
  return `...\n${joined.slice(joined.length - maxChars)}`;
}
