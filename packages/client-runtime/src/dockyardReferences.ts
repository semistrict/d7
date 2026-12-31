import { composerCodeBlockRanges } from "@t3tools/shared/composerCodeFence";
import { excludeOverlappingRanges } from "@t3tools/shared/composerInlineTokens";
import { UNFINISHED_DRIVE_PATH } from "@t3tools/shared/markdownLinks";
import { parseUrl } from "@t3tools/shared/url";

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

export interface WorkstreamLink {
  readonly workstreamId: string;
  readonly itemId?: string | undefined;
}

const ENTITY_ID_RE = /^(ws|wsi|mem|rev|uq)_[A-Za-z0-9_-]{4,64}$/;
const WORKSTREAM_ID_RE = /^ws_[A-Za-z0-9_-]{4,64}$/;
const WORKSTREAM_ITEM_ID_RE = /^wsi_[A-Za-z0-9_-]{4,64}$/;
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

function isDockyardAppOrigin(url: URL, appOrigins: ReadonlyArray<string>): boolean {
  if (url.origin === "null") return false;
  if (appOrigins.some((origin) => parseUrl(origin)?.origin === url.origin)) {
    return true;
  }
  if (url.protocol !== "https:") return false;
  const hostname = url.hostname.toLowerCase();
  return hostname === "d7.semistrict.com" || hostname.endsWith(".d7.semistrict.com");
}

function parseWorkstreamPath(
  pathname: string,
  searchParams: URLSearchParams,
  hash: string,
): WorkstreamLink | null {
  const normalizedPath = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (!normalizedPath.startsWith("/workstreams/")) return null;
  const segment = normalizedPath.slice("/workstreams/".length);
  if (!segment || segment.includes("/")) return null;
  let workstreamId: string;
  try {
    workstreamId = decodeURIComponent(segment);
  } catch {
    return null;
  }
  if (!WORKSTREAM_ID_RE.test(workstreamId)) return null;

  const queryItem = searchParams.get("item")?.trim();
  const hashItem = hash.startsWith("#") ? hash.slice(1).trim() : hash.trim();
  const candidateItem = queryItem || hashItem;
  const itemId =
    candidateItem && WORKSTREAM_ITEM_ID_RE.test(candidateItem) ? candidateItem : undefined;

  return itemId ? { workstreamId, itemId } : { workstreamId };
}

/** Parses a relative `/workstreams/ws_…` or Dockyard hosted workstream URL. */
export function parseWorkstreamLinkHref(
  href: string,
  appOrigins: ReadonlyArray<string> = [],
): WorkstreamLink | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/workstreams/")) {
    const url = parseUrl(`https://d7.local${trimmed}`);
    if (!url) return null;
    return parseWorkstreamPath(url.pathname, url.searchParams, url.hash);
  }
  if (!/^https?:/i.test(trimmed)) return null;
  const url = parseUrl(trimmed);
  if (!url || !isDockyardAppOrigin(url, appOrigins)) return null;
  return parseWorkstreamPath(url.pathname, url.searchParams, url.hash);
}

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

/** Formats a workstream or workstream-item reference as a Markdown link for clipboard copy. */
export function formatWorkstreamMarkdownLink(input: {
  readonly workstreamId: string;
  readonly title: string;
  readonly origin: string;
  readonly itemId?: string | undefined;
}): string {
  const url = buildWorkstreamShareUrl(input);
  const label = escapeMarkdownLinkLabel(input.title);
  return label ? `[${label}](${url})` : url;
}
