import type { DockyardContext } from "~/lib/dockyardApi";
import { formatDockyardMemberLabel } from "../DockyardMemberAvatar";

export interface ActiveMentionTrigger {
  readonly query: string;
  readonly rangeStart: number;
  readonly rangeEnd: number;
}

export type MentionCandidate =
  | {
      readonly kind: "user";
      readonly id: string;
      readonly handle: string;
      readonly displayName: string;
      readonly avatarUrl: string | null;
      readonly isSelf: boolean;
    }
  | {
      readonly kind: "team";
      readonly id: string;
      readonly handle: string;
      readonly displayName: string;
      readonly memberCount: number;
    };

export type MentionTextSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "user";
      readonly raw: string;
      readonly handle: string;
      readonly userId: string;
      readonly displayName: string;
      readonly avatarUrl: string | null;
      readonly isSelf: boolean;
    }
  | {
      readonly kind: "team";
      readonly raw: string;
      readonly handle: string;
      readonly teamId: string;
      readonly name: string;
      readonly memberCount: number;
    };

const HANDLE_CHAR_RE = /^[A-Za-z0-9._-]$/;
const EMAIL_LOCAL_BEFORE_AT_RE = /^[A-Za-z0-9._%+-]$/;
const VALID_TRIGGER_BEFORE_AT_RE = /^[\s([{'"<,:;!?-]$/;
const HANDLE_START_RE = /^[A-Za-z0-9]$/;
const MAX_HANDLE_LENGTH = 64;

function normalizeHandle(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/^@+/, "");
}

function isInsideCodeAt(text: string, index: number): boolean {
  let inFence = false;
  let inInline = false;
  let i = 0;
  while (i < index) {
    if (!inInline && text.startsWith("```", i) && (i === 0 || text[i - 1] === "\n")) {
      inFence = !inFence;
      const newline = text.indexOf("\n", i + 3);
      if (newline === -1 || newline >= index) return true;
      i = newline + 1;
      continue;
    }
    if (!inFence && text[i] === "`") {
      if (text[i - 1] !== "\\") {
        inInline = !inInline;
      }
      i += 1;
      continue;
    }
    if (inInline && text[i] === "\n") {
      inInline = false;
    }
    i += 1;
  }
  return inFence || inInline;
}

/**
 * Detects an active `@query` mention trigger right before `caretIndex`.
 * Ignores emails (e.g. `alice@example.com`) and code spans.
 */
export function detectActiveMentionTrigger(
  text: string,
  caretIndex: number,
): ActiveMentionTrigger | null {
  const clampedCaret = Math.max(0, Math.min(text.length, caretIndex));
  if (clampedCaret === 0) return null;

  let start = clampedCaret;
  while (start > 0 && HANDLE_CHAR_RE.test(text[start - 1]!)) {
    start -= 1;
  }
  if (start === 0 || text[start - 1] !== "@") return null;

  const atIndex = start - 1;
  const query = text.slice(start, clampedCaret);
  if (query.length > MAX_HANDLE_LENGTH) return null;

  if (atIndex > 0) {
    const prev = text[atIndex - 1]!;
    if (EMAIL_LOCAL_BEFORE_AT_RE.test(prev) || !VALID_TRIGGER_BEFORE_AT_RE.test(prev)) {
      return null;
    }
  }

  if (isInsideCodeAt(text, atIndex)) return null;

  return {
    query,
    rangeStart: atIndex,
    rangeEnd: clampedCaret,
  };
}

function candidateRank(handleLower: string, displayNameLower: string, queryLower: string): number {
  if (queryLower.length === 0) return 0;
  if (handleLower === queryLower) return 0;
  if (handleLower.startsWith(queryLower)) return 1;
  if (displayNameLower.startsWith(queryLower)) return 2;
  const words = displayNameLower.split(/[\s._-]+/);
  if (words.some((word) => word.startsWith(queryLower))) return 3;
  if (handleLower.includes(queryLower)) return 4;
  if (displayNameLower.includes(queryLower)) return 5;
  return -1;
}

export function matchMentionCandidates(
  context: DockyardContext,
  query: string,
): ReadonlyArray<MentionCandidate> {
  const queryLower = query.trim().replace(/^@+/, "").toLowerCase();
  const seenUserIds = new Set<string>();
  const ranked: Array<{ readonly score: number; readonly candidate: MentionCandidate }> = [];

  const pushUser = (user: {
    readonly userId: string;
    readonly handle: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
  }) => {
    if (!user.handle || seenUserIds.has(user.userId)) return;
    seenUserIds.add(user.userId);
    const score = candidateRank(
      user.handle.toLowerCase(),
      user.displayName.toLowerCase(),
      queryLower,
    );
    if (score === -1) return;
    ranked.push({
      score,
      candidate: {
        kind: "user",
        id: user.userId,
        handle: user.handle,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        isSelf: user.userId === context.user.userId,
      },
    });
  };

  for (const member of context.members) {
    if (member.status !== "active") continue;
    const handle = normalizeHandle(member.login) || normalizeHandle(member.githubLogin);
    if (!handle) continue;
    pushUser({
      userId: member.userId,
      handle,
      displayName: formatDockyardMemberLabel(member),
      avatarUrl: member.avatarUrl,
    });
  }

  // Ensure the current user is always mentionable even if missing from `members`.
  const selfHandle =
    normalizeHandle(context.user.login) ||
    normalizeHandle(context.user.username) ||
    normalizeHandle(context.user.githubLogin);
  if (selfHandle) {
    pushUser({
      userId: context.user.userId,
      handle: selfHandle,
      displayName: formatDockyardMemberLabel(context.user),
      avatarUrl: context.user.avatarUrl,
    });
  }

  for (const team of context.teams) {
    const handle = normalizeHandle(team.slug);
    if (!handle) continue;
    const score = candidateRank(handle.toLowerCase(), team.name.toLowerCase(), queryLower);
    if (score === -1) continue;
    ranked.push({
      score,
      candidate: {
        kind: "team",
        id: team.teamId,
        handle,
        displayName: team.name,
        memberCount: team.memberCount,
      },
    });
  }

  ranked.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.candidate.kind !== b.candidate.kind) {
      return a.candidate.kind === "user" ? -1 : 1;
    }
    return a.candidate.displayName.localeCompare(b.candidate.displayName);
  });

  return ranked.map((entry) => entry.candidate);
}

interface RawMentionToken {
  readonly start: number;
  readonly end: number;
  readonly handle: string;
  readonly raw: string;
}

function scanMentionTokens(text: string): ReadonlyArray<RawMentionToken> {
  if (!text.includes("@")) return [];

  const tokens: RawMentionToken[] = [];
  let inFence = false;
  let inInline = false;
  let i = 0;

  while (i < text.length) {
    if (!inInline && text.startsWith("```", i) && (i === 0 || text[i - 1] === "\n")) {
      inFence = !inFence;
      const newline = text.indexOf("\n", i + 3);
      if (newline === -1) break;
      i = newline + 1;
      continue;
    }
    if (!inFence && text[i] === "`") {
      if (text[i - 1] !== "\\") {
        inInline = !inInline;
      }
      i += 1;
      continue;
    }
    if (inInline && text[i] === "\n") {
      inInline = false;
      i += 1;
      continue;
    }
    if (inFence || inInline || text[i] !== "@") {
      i += 1;
      continue;
    }

    if (
      i > 0 &&
      (EMAIL_LOCAL_BEFORE_AT_RE.test(text[i - 1]!) ||
        !VALID_TRIGGER_BEFORE_AT_RE.test(text[i - 1]!))
    ) {
      i += 1;
      continue;
    }

    const handleStart = i + 1;
    if (handleStart >= text.length || !HANDLE_START_RE.test(text[handleStart]!)) {
      i += 1;
      continue;
    }

    let handleEnd = handleStart + 1;
    while (
      handleEnd < text.length &&
      handleEnd - handleStart < MAX_HANDLE_LENGTH &&
      HANDLE_CHAR_RE.test(text[handleEnd]!)
    ) {
      handleEnd += 1;
    }

    // Trim trailing dots so sentence punctuation like "ping @alice." leaves the period intact.
    while (handleEnd > handleStart && text[handleEnd - 1] === ".") {
      handleEnd -= 1;
    }

    // Ignore email-like tokens immediately followed by another `@`, and scoped paths/packages like `@org/pkg` or `@org\pkg`.
    if (
      handleEnd < text.length &&
      (text[handleEnd] === "@" || text[handleEnd] === "/" || text[handleEnd] === "\\")
    ) {
      i = handleEnd + 1;
      continue;
    }

    if (handleEnd > handleStart) {
      tokens.push({
        start: i,
        end: handleEnd,
        handle: text.slice(handleStart, handleEnd),
        raw: text.slice(i, handleEnd),
      });
    }
    i = handleEnd;
  }

  return tokens;
}

export function extractMentionHandles(text: string): ReadonlyArray<string> {
  const seen = new Set<string>();
  const handles: string[] = [];
  for (const token of scanMentionTokens(text)) {
    const normalized = token.handle.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    handles.push(normalized);
  }
  return handles;
}

interface ResolvedUserTarget {
  readonly userId: string;
  readonly handle: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly isSelf: boolean;
}

interface ResolvedTeamTarget {
  readonly teamId: string;
  readonly handle: string;
  readonly name: string;
  readonly memberCount: number;
}

function buildMentionLookups(context: DockyardContext): {
  readonly usersByHandle: ReadonlyMap<string, ResolvedUserTarget>;
  readonly teamsBySlug: ReadonlyMap<string, ResolvedTeamTarget>;
} {
  const usersByHandle = new Map<string, ResolvedUserTarget>();
  const teamsBySlug = new Map<string, ResolvedTeamTarget>();

  const registerUser = (keys: ReadonlyArray<string>, target: ResolvedUserTarget) => {
    for (const key of keys) {
      const normalized = normalizeHandle(key).toLowerCase();
      if (normalized && !usersByHandle.has(normalized)) {
        usersByHandle.set(normalized, target);
      }
    }
  };

  for (const member of context.members) {
    if (member.status !== "active") continue;
    const primaryHandle = normalizeHandle(member.login) || normalizeHandle(member.githubLogin);
    if (!primaryHandle) continue;
    registerUser([member.login, member.githubLogin], {
      userId: member.userId,
      handle: primaryHandle,
      displayName: formatDockyardMemberLabel(member),
      avatarUrl: member.avatarUrl,
      isSelf: member.userId === context.user.userId,
    });
  }

  const selfPrimaryHandle =
    normalizeHandle(context.user.login) ||
    normalizeHandle(context.user.username) ||
    normalizeHandle(context.user.githubLogin);
  if (selfPrimaryHandle) {
    registerUser([context.user.login, context.user.username, context.user.githubLogin], {
      userId: context.user.userId,
      handle: selfPrimaryHandle,
      displayName: formatDockyardMemberLabel(context.user),
      avatarUrl: context.user.avatarUrl,
      isSelf: true,
    });
  }

  for (const team of context.teams) {
    const slug = normalizeHandle(team.slug);
    if (!slug) continue;
    const key = slug.toLowerCase();
    if (!teamsBySlug.has(key)) {
      teamsBySlug.set(key, {
        teamId: team.teamId,
        handle: slug,
        name: team.name,
        memberCount: team.memberCount,
      });
    }
  }

  return { usersByHandle, teamsBySlug };
}

function appendTextSegment(segments: MentionTextSegment[], chunk: string): void {
  if (!chunk) return;
  const previous = segments.at(-1);
  if (previous?.kind === "text") {
    segments[segments.length - 1] = { kind: "text", text: previous.text + chunk };
  } else {
    segments.push({ kind: "text", text: chunk });
  }
}

export function splitTextWithMentions(
  text: string,
  context: DockyardContext | null,
): ReadonlyArray<MentionTextSegment> {
  if (!text) return [];
  if (!context || !text.includes("@")) {
    return [{ kind: "text", text }];
  }

  const tokens = scanMentionTokens(text);
  if (tokens.length === 0) {
    return [{ kind: "text", text }];
  }

  const { usersByHandle, teamsBySlug } = buildMentionLookups(context);
  const segments: MentionTextSegment[] = [];
  let cursor = 0;

  for (const token of tokens) {
    const lookupKey = token.handle.toLowerCase();
    const user = usersByHandle.get(lookupKey);
    const team = user ? undefined : teamsBySlug.get(lookupKey);

    if (!user && !team) continue;

    if (token.start > cursor) {
      appendTextSegment(segments, text.slice(cursor, token.start));
    }

    if (user) {
      segments.push({
        kind: "user",
        raw: token.raw,
        handle: user.handle,
        userId: user.userId,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        isSelf: user.isSelf,
      });
    } else if (team) {
      segments.push({
        kind: "team",
        raw: token.raw,
        handle: team.handle,
        teamId: team.teamId,
        name: team.name,
        memberCount: team.memberCount,
      });
    }
    cursor = token.end;
  }

  if (cursor < text.length) {
    appendTextSegment(segments, text.slice(cursor));
  }

  return segments;
}
