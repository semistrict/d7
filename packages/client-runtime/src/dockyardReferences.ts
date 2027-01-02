import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { composerCodeBlockRanges } from "@t3tools/shared/composerCodeFence";
import { excludeOverlappingRanges } from "@t3tools/shared/composerInlineTokens";
import { UNFINISHED_DRIVE_PATH } from "@t3tools/shared/markdownLinks";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
export { parseWorkstreamLinkHref, type WorkstreamLink } from "@t3tools/shared/workstreamLinks";

export type DockyardEntityKind =
  | "workstream"
  | "workstream-item"
  | "memory"
  | "review"
  | "question";

export interface DockyardEntityReference {
  readonly kind: DockyardEntityKind;
  readonly id: string;
}

export interface InlineDockyardReferenceMatch extends DockyardEntityReference {
  readonly start: number;
  readonly end: number;
  readonly rawText: string;
}

const ENTITY_ID_RE = /^(ws|wsi|mem|rev|uq)_[A-Za-z0-9_-]{4,64}$/;
const INLINE_ENTITY_RE =
  /\b(ws|wsi|mem|rev|uq)_[A-Za-z0-9_-]{4,64}(?=$|[^A-Za-z0-9_/\\.-]|\.(?![A-Za-z0-9_-]))/g;
const DISALLOWED_PRECEDING_CHAR_RE = /[A-Za-z0-9_/:.\\-]/;

function kindFromPrefix(prefix: string): DockyardEntityKind {
  switch (prefix) {
    case "ws":
      return "workstream";
    case "wsi":
      return "workstream-item";
    case "rev":
      return "review";
    case "uq":
      return "question";
    default:
      return "memory";
  }
}

function hasEntityPrefixCandidate(text: string): boolean {
  return (
    text.includes("ws_") ||
    text.includes("wsi_") ||
    text.includes("mem_") ||
    text.includes("rev_") ||
    text.includes("uq_")
  );
}

/** Parses a standalone Dockyard entity id such as an inline code span (`ws_…`, `wsi_…`, `mem_…`, `rev_…`, `uq_…`). */
export function parseDockyardEntityId(raw: string): DockyardEntityReference | null {
  const trimmed = raw.trim();
  const match = ENTITY_ID_RE.exec(trimmed);
  if (!match) return null;
  return {
    kind: kindFromPrefix(match[1]!),
    id: trimmed,
  };
}

/** Fast check used before splitting text nodes for inline Dockyard entity chips. */
export function hasInlineDockyardReferenceCandidate(text: string): boolean {
  if (!hasEntityPrefixCandidate(text)) {
    return false;
  }
  return collectInlineDockyardReferences(text).length > 0;
}

/** Finds bare `ws_…`, `wsi_…`, `mem_…`, `rev_…`, and `uq_…` tokens in prose, skipping paths and composite ids like `d7:coordinator:ws_…`. */
export function collectInlineDockyardReferences(
  text: string,
): ReadonlyArray<InlineDockyardReferenceMatch> {
  if (!hasEntityPrefixCandidate(text)) {
    return [];
  }
  const matches: InlineDockyardReferenceMatch[] = [];
  const pattern = new RegExp(INLINE_ENTITY_RE.source, "g");
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const start = match.index;
    if (start > 0 && DISALLOWED_PRECEDING_CHAR_RE.test(text[start - 1]!)) {
      continue;
    }
    const rawText = match[0];
    matches.push({
      kind: kindFromPrefix(match[1]!),
      id: rawText,
      start,
      end: start + rawText.length,
      rawText,
    });
  }
  return matches;
}

/** Leaves out bare entity ids inside fenced code blocks, matching sent messages and the web composer. */
export function collectInlineDockyardReferencesOutsideCodeBlocks(
  text: string,
): ReadonlyArray<InlineDockyardReferenceMatch> {
  const matches = collectInlineDockyardReferences(text);
  if (matches.length === 0) return matches;
  return excludeOverlappingRanges(matches, composerCodeBlockRanges(text));
}

/** Replaces known bare entity ids with their titles for one-line previews; unknown ids stay raw. */
export function dockyardReferencesToPlainText(
  text: string,
  labelFor: (reference: InlineDockyardReferenceMatch) => string | undefined,
): string {
  const matches = collectInlineDockyardReferencesOutsideCodeBlocks(text);
  if (matches.length === 0) return text;
  let result = "";
  let cursor = 0;
  for (const match of matches) {
    const label = labelFor(match);
    if (label === undefined) continue;
    result += text.slice(cursor, match.start) + label;
    cursor = match.end;
  }
  return result + text.slice(cursor);
}

/** Where a client without an organization address of its own opens D7 Cloud pages. */
export const DOCKYARD_ORIGIN = "https://d7.semistrict.com";

/** Builds a shareable URL for a Dockyard 7 workstream (optionally targeting an item). */
export function buildWorkstreamShareUrl(input: {
  readonly workstreamId: string;
  readonly origin: string;
  readonly itemId?: string | undefined;
}): string {
  const base = `${input.origin.replace(/\/+$/g, "")}/workstreams/${encodeURIComponent(input.workstreamId)}`;
  return input.itemId ? `${base}?item=${encodeURIComponent(input.itemId)}` : base;
}

const escapeMarkdownLinkLabel = (label: string) =>
  label
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[[\]\\*_`~<&|$]/g, (character, index: number, text: string) =>
      UNFINISHED_DRIVE_PATH.test(text.slice(text.lastIndexOf(" ", index) + 1, index))
        ? `&#${character.charCodeAt(0)};`
        : `\\${character}`,
    );

/**
 * Formats a workstream or workstream-item reference as a Markdown link. Text that leaves the app,
 * such as a copy, needs an `origin`; text the app itself renders does not.
 */
export function formatWorkstreamMarkdownLink(input: {
  readonly workstreamId: string;
  readonly title: string;
  readonly origin?: string | undefined;
  readonly itemId?: string | undefined;
}): string {
  const url = buildWorkstreamShareUrl({ ...input, origin: input.origin ?? "" });
  const label = escapeMarkdownLinkLabel(input.title);
  return label ? `[${label}](${url})` : url;
}

/**
 * A Markdown link to a thread as D7 Cloud names it, for text the app renders. Without the thread's
 * machine there is nothing to open, so the title stays plain text.
 */
export function sharedThreadLink(
  thread: { readonly environmentId: string | null; readonly threadId: string | null },
  title: string,
): string {
  if (!thread.environmentId || !thread.threadId) return escapeMarkdownLinkLabel(title);
  return formatThreadLink(
    {
      environmentId: EnvironmentId.make(thread.environmentId),
      threadId: ThreadId.make(thread.threadId),
    },
    title,
  );
}
