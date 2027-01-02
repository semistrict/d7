import type {
  PullRequestReviewGuideExcerpt,
  PullRequestReviewGuideNote,
  PullRequestReviewGuideStop,
} from "@t3tools/contracts/pullRequestReviewGuide";
import type {
  ReviewGuideGeneratedExcerpt,
  ReviewGuideGeneratedNote,
  ReviewGuideGenerationResult,
} from "@t3tools/provider-core/server/textGeneration";
import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";

const MAX_EXCERPT_LINES = 25;

interface LineRange {
  readonly start: number;
  readonly end: number;
}

interface FileHunks {
  readonly new: Array<LineRange>;
  readonly old: Array<LineRange>;
}

export interface ReviewGuideFileContents {
  readonly new?: string | undefined;
  readonly old?: string | undefined;
}

export interface ReviewGuideChange {
  readonly files: ReadonlyArray<string>;
  readonly hunks: ReadonlyMap<string, FileHunks>;
  readonly oldPaths: ReadonlyMap<string, string>;
}

export type MatchLinesResult =
  | { readonly kind: "matched"; readonly startLine: number; readonly endLine: number }
  | { readonly kind: "not-found" }
  | { readonly kind: "ambiguous"; readonly matchCount: number };

export interface RejectedReviewGuideMatch {
  readonly path: string;
  readonly side?: "new" | "old" | undefined;
  readonly field: "startMatch" | "endMatch" | "range" | "lineMatch";
  readonly reason: "not-found" | "ambiguous" | "reversed";
  readonly matchCount?: number | undefined;
}

export interface NormalizedReviewGuide {
  readonly stops: ReadonlyArray<PullRequestReviewGuideStop>;
  readonly rejectedMatches: ReadonlyArray<RejectedReviewGuideMatch>;
}

export const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const hunkRange = (start: string, count: string | undefined): LineRange | null => {
  const lines = count === undefined ? 1 : Number(count);
  return lines === 0 ? null : { start: Number(start), end: Number(start) + lines - 1 };
};

/**
 * Git quotes a name holding a tab, quote or backslash, and ends an unquoted name holding a space
 * with a tab, so the first literal tab is never part of what the file is called.
 */
export function headerPath(line: string, prefix: string): string | null {
  const rest = line.slice(4);
  const tab = rest.indexOf("\t");
  const token = tab === -1 ? rest : rest.slice(0, tab);
  const path = token.startsWith('"') ? unquoteGitPatchPath(token) : token;
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

const HEADER_CANDIDATE = /(?:^|\n)((?:diff --git |--- |\+\+\+ |@@)[^\n]*?)(?=\r?\n|$)/g;

export function parseReviewGuideChange(nameOnly: string, patch: string): ReviewGuideChange {
  const hunks = new Map<string, FileHunks>();
  const oldPaths = new Map<string, string>();
  let oldPath: string | null = null;
  let current: FileHunks | null = null;
  // Inside a file's hunks a `--- ` or `+++ ` line is a removed or added source line, not a header.
  let inHunks = false;
  // Only header candidates matter, so skip splitting (and allocating) every other patch line.
  for (const match of patch.matchAll(HEADER_CANDIDATE)) {
    const line = match[1]!;
    if (line.startsWith("diff --git ")) {
      oldPath = null;
      current = null;
      inHunks = false;
    } else if (!inHunks && line.startsWith("--- ")) {
      oldPath = headerPath(line, "a/");
    } else if (!inHunks && line.startsWith("+++ ")) {
      const path = headerPath(line, "b/") ?? oldPath;
      if (path === null) continue;
      if (oldPath !== null && oldPath !== path) {
        oldPaths.set(path, oldPath);
      }
      current = hunks.get(path) ?? { new: [], old: [] };
      hunks.set(path, current);
    } else if (current !== null) {
      const header = HUNK_HEADER.exec(line);
      if (header === null) continue;
      inHunks = true;
      const removed = hunkRange(header[1]!, header[2]);
      const added = hunkRange(header[3]!, header[4]);
      if (removed !== null) current.old.push(removed);
      if (added !== null) current.new.push(added);
    }
  }
  return { files: nameOnly.split("\0").filter((path) => path !== ""), hunks, oldPaths };
}

export function splitFileLines(content: string): ReadonlyArray<string> {
  if (content === "") return [];
  const normalized = content.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const withoutTrailingNewline = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return withoutTrailingNewline.split("\n");
}

function splitMatchLines(match: string): ReadonlyArray<string> {
  const normalized = match.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const withoutTrailingNewline = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (withoutTrailingNewline === "") return [];
  const lines = withoutTrailingNewline.split("\n");
  if (lines.every((line) => line.trim() === "")) return [];
  return lines;
}

/**
 * Finds `matchText` as consecutive whole lines in `fileLines`, enforcing that it occurs at most
 * once in the file (must be distinct). Falls back to whitespace-trimmed whole-line comparison only
 * when exact comparison finds zero matches, while still requiring uniqueness across the file.
 */
export function matchDistinctLines(
  fileLines: ReadonlyArray<string>,
  matchText: string,
): MatchLinesResult {
  const needle = splitMatchLines(matchText);
  if (needle.length === 0 || needle.length > fileLines.length) {
    return { kind: "not-found" };
  }

  const findMatches = (equals: (fileLine: string, needleLine: string) => boolean) => {
    const hits: Array<number> = [];
    const lastStart = fileLines.length - needle.length;
    for (let index = 0; index <= lastStart; index += 1) {
      let matched = true;
      for (let offset = 0; offset < needle.length; offset += 1) {
        if (!equals(fileLines[index + offset]!, needle[offset]!)) {
          matched = false;
          break;
        }
      }
      if (matched) hits.push(index);
    }
    return hits;
  };

  const exact = findMatches((a, b) => a === b);
  if (exact.length === 1) {
    const first = exact[0]!;
    return { kind: "matched", startLine: first + 1, endLine: first + needle.length };
  }
  if (exact.length > 1) {
    return { kind: "ambiguous", matchCount: exact.length };
  }

  const trimmed = findMatches((a, b) => a.trim() === b.trim());
  if (trimmed.length === 1) {
    const first = trimmed[0]!;
    return { kind: "matched", startLine: first + 1, endLine: first + needle.length };
  }
  if (trimmed.length > 1) {
    return { kind: "ambiguous", matchCount: trimmed.length };
  }

  return { kind: "not-found" };
}

function clampExcerpt(
  excerpt: PullRequestReviewGuideExcerpt,
  change: ReviewGuideChange,
): ReadonlyArray<PullRequestReviewGuideExcerpt> {
  return (change.hunks.get(excerpt.path)?.[excerpt.side] ?? [])
    .filter((hunk) => hunk.start <= excerpt.end && excerpt.start <= hunk.end)
    .map((hunk, index) => ({
      ...excerpt,
      caption: index === 0 ? excerpt.caption : "",
      start: Math.max(excerpt.start, hunk.start),
      end: Math.min(excerpt.end, hunk.end),
    }));
}

function mergeExcerpts(
  excerpts: ReadonlyArray<PullRequestReviewGuideExcerpt>,
): Array<PullRequestReviewGuideExcerpt> {
  let merged: Array<PullRequestReviewGuideExcerpt> = [];
  for (const excerpt of excerpts) {
    const touches = (other: PullRequestReviewGuideExcerpt) =>
      other.path === excerpt.path &&
      other.side === excerpt.side &&
      other.start <= excerpt.end + 1 &&
      excerpt.start <= other.end + 1;
    // An excerpt can bridge several earlier ones; fold them all into the first.
    const group = merged.filter(touches);
    const first = group[0];
    if (first === undefined) {
      merged.push(excerpt);
      continue;
    }
    const combined = {
      ...first,
      start: Math.min(excerpt.start, ...group.map((other) => other.start)),
      end: Math.max(excerpt.end, ...group.map((other) => other.end)),
      caption: group.find((other) => other.caption)?.caption ?? excerpt.caption,
    };
    merged = merged.flatMap((other) =>
      other === first ? [combined] : touches(other) ? [] : [other],
    );
  }
  return merged.map((excerpt) => ({
    ...excerpt,
    end: Math.min(excerpt.end, excerpt.start + MAX_EXCERPT_LINES - 1),
  }));
}

const nonEmpty = (value: string) => value.trim() !== "";

export function normalizeReviewGuide(
  guide: ReviewGuideGenerationResult,
  change: ReviewGuideChange,
  fileContents: ReadonlyMap<string, ReviewGuideFileContents>,
): NormalizedReviewGuide {
  const changed = new Set(change.files);
  const inChange = (path: string) => changed.has(path);
  const rejectedMatches: Array<RejectedReviewGuideMatch> = [];
  const lineCache = new Map<string, ReadonlyArray<string> | null>();

  const getFileLines = (path: string, side: "new" | "old"): ReadonlyArray<string> | null => {
    const key = `${side}\0${path}`;
    const cached = lineCache.get(key);
    if (cached !== undefined) return cached;
    const content = fileContents.get(path)?.[side];
    const lines = content === undefined ? null : splitFileLines(content);
    lineCache.set(key, lines);
    return lines;
  };

  const resolveExcerpt = (
    excerpt: ReviewGuideGeneratedExcerpt,
  ): ReadonlyArray<PullRequestReviewGuideExcerpt> => {
    if (!inChange(excerpt.path)) return [];
    const fileLines = getFileLines(excerpt.path, excerpt.side);
    if (fileLines === null) {
      rejectedMatches.push({
        path: excerpt.path,
        side: excerpt.side,
        field: "startMatch",
        reason: "not-found",
      });
      return [];
    }
    const startMatch = matchDistinctLines(fileLines, excerpt.startMatch);
    if (startMatch.kind !== "matched") {
      rejectedMatches.push({
        path: excerpt.path,
        side: excerpt.side,
        field: "startMatch",
        reason: startMatch.kind,
        ...(startMatch.kind === "ambiguous" ? { matchCount: startMatch.matchCount } : {}),
      });
      return [];
    }
    const endMatch = matchDistinctLines(fileLines, excerpt.endMatch);
    if (endMatch.kind !== "matched") {
      rejectedMatches.push({
        path: excerpt.path,
        side: excerpt.side,
        field: "endMatch",
        reason: endMatch.kind,
        ...(endMatch.kind === "ambiguous" ? { matchCount: endMatch.matchCount } : {}),
      });
      return [];
    }
    if (startMatch.startLine > endMatch.startLine || startMatch.endLine > endMatch.endLine) {
      rejectedMatches.push({
        path: excerpt.path,
        side: excerpt.side,
        field: "range",
        reason: "reversed",
      });
      return [];
    }
    return clampExcerpt(
      {
        path: excerpt.path,
        side: excerpt.side,
        start: startMatch.startLine,
        end: endMatch.endLine,
        caption: excerpt.caption,
      },
      change,
    );
  };

  const resolveNote = (
    note: ReviewGuideGeneratedNote,
    excerpts: ReadonlyArray<PullRequestReviewGuideExcerpt>,
  ): PullRequestReviewGuideNote | null => {
    if (!nonEmpty(note.title)) return null;
    const pathExcerpts = excerpts.filter((excerpt) => excerpt.path === note.path);
    if (pathExcerpts.length === 0) return null;
    const sides = [...new Set(pathExcerpts.map((excerpt) => excerpt.side))];
    let recordedAmbiguous = false;
    for (const side of sides) {
      const fileLines = getFileLines(note.path, side);
      if (fileLines === null) continue;
      const matched = matchDistinctLines(fileLines, note.lineMatch);
      if (matched.kind === "ambiguous") {
        recordedAmbiguous = true;
        rejectedMatches.push({
          path: note.path,
          side,
          field: "lineMatch",
          reason: "ambiguous",
          matchCount: matched.matchCount,
        });
        continue;
      }
      if (matched.kind !== "matched") continue;
      const sideExcerpts = pathExcerpts.filter((excerpt) => excerpt.side === side);
      const exactAnchor = sideExcerpts.find(
        (excerpt) => excerpt.start <= matched.startLine && matched.startLine <= excerpt.end,
      );
      if (exactAnchor !== undefined) {
        return {
          path: note.path,
          line: matched.startLine,
          title: note.title,
          body: note.body,
        };
      }
      const overlappingAnchor = sideExcerpts.find(
        (excerpt) => excerpt.start <= matched.endLine && matched.startLine <= excerpt.end,
      );
      if (overlappingAnchor !== undefined) {
        return {
          path: note.path,
          line: Math.max(matched.startLine, overlappingAnchor.start),
          title: note.title,
          body: note.body,
        };
      }
    }
    if (!recordedAmbiguous) {
      rejectedMatches.push({
        path: note.path,
        ...(sides.length === 1 ? { side: sides[0] } : {}),
        field: "lineMatch",
        reason: "not-found",
      });
    }
    return null;
  };

  const shaped: Array<PullRequestReviewGuideStop> = guide.stops
    .filter((stop) => nonEmpty(stop.title))
    .map((stop) => {
      const excerpts = mergeExcerpts(stop.excerpts.flatMap(resolveExcerpt));
      return {
        ...stop,
        attention: stop.attention !== null && nonEmpty(stop.attention.note) ? stop.attention : null,
        excerpts,
        files: stop.files
          .filter((file) => inChange(file.path))
          .map(({ path, note }) => (note?.trim() ? { path, note } : { path })),
        notes: stop.notes.flatMap((note) => {
          const resolved = resolveNote(note, excerpts);
          return resolved === null ? [] : [resolved];
        }),
        questions: stop.questions.filter(nonEmpty),
      };
    });

  const placed = new Set(shaped.flatMap((stop) => stop.excerpts.map((excerpt) => excerpt.path)));
  const stops = shaped.map((stop) => {
    const files = new Map<string, (typeof stop.files)[number]>();
    for (const file of stop.files) {
      const kept = files.get(file.path);
      if (kept !== undefined) {
        // A repeat keeps the first row's place but can supply its missing note.
        if (kept.note === undefined && file.note !== undefined) files.set(file.path, file);
      } else if (!placed.has(file.path)) {
        placed.add(file.path);
        files.set(file.path, file);
      }
    }
    return { ...stop, files: [...files.values()] };
  });
  const unplaced = change.files.filter((path) => !placed.has(path));
  if (unplaced.length > 0) {
    stops.push({
      title: "Other files",
      summary: "Changed files the tour does not otherwise cover.",
      attention: null,
      excerpts: [],
      files: unplaced.map((path) => ({ path })),
      notes: [],
      questions: [],
    });
  }

  return { stops, rejectedMatches };
}
