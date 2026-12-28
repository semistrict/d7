export type CloudMemoryScope = "org" | "project" | "user";

export type CloudMemoryRevisionAction = "created" | "updated" | "archived" | "restored";

export interface CloudMemory {
  readonly id: string;
  readonly orgId: string;
  readonly slug: string;
  readonly summary: string;
  readonly body: string;
  readonly rationale: string;
  readonly scope: CloudMemoryScope;
  /** Unified CloudProject id when scoped to a project (or user+project). */
  readonly projectId: string | null;
  /** Target org member userId when targeted to a specific teammate or self. */
  readonly targetUserId: string | null;
  readonly targetUserDisplayName: string | null;
  readonly whenFiles: ReadonlyArray<string>;
  readonly authorUserId: string;
  readonly authorDisplayName: string;
  readonly authorAvatarUrl: string | null;
  readonly updatedByUserId: string;
  readonly updatedByDisplayName: string;
  readonly revision: number;
  readonly archivedAt: number | null;
  readonly archivedReason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly syncRevision?: number;
}

export interface CloudMemoryRevision {
  readonly id: string;
  readonly memoryId: string;
  readonly revision: number;
  readonly slug: string;
  readonly summary: string;
  readonly body: string;
  readonly rationale: string;
  readonly scope: CloudMemoryScope;
  readonly projectId: string | null;
  readonly targetUserId: string | null;
  readonly whenFiles: ReadonlyArray<string>;
  readonly editorUserId: string;
  readonly editorDisplayName: string;
  readonly action: CloudMemoryRevisionAction;
  readonly reason: string | null;
  readonly createdAt: number;
}

export interface CloudMemoryCreateInput {
  readonly slug: string;
  readonly summary: string;
  readonly body: string;
  readonly rationale?: string | undefined;
  readonly scope?: CloudMemoryScope | undefined;
  readonly projectId?: string | null | undefined;
  readonly targetUserId?: string | null | undefined;
  readonly whenFiles?: ReadonlyArray<string> | undefined;
}

export interface CloudMemoryUpdatePatch {
  readonly slug?: string | undefined;
  readonly summary?: string | undefined;
  readonly body?: string | undefined;
  readonly rationale?: string | undefined;
  readonly scope?: CloudMemoryScope | undefined;
  readonly projectId?: string | null | undefined;
  readonly targetUserId?: string | null | undefined;
  readonly whenFiles?: ReadonlyArray<string> | undefined;
}

export interface CloudMemoryImportEntry {
  readonly slug: string;
  readonly summary: string;
  readonly body: string;
  readonly rationale?: string | undefined;
  readonly scope?: CloudMemoryScope | undefined;
  /** Optional cloud project ID, repo slug (owner/repo), or project title to match against org Cloud Projects. */
  readonly projectId?: string | null | undefined;
  readonly projectRepo?: string | null | undefined;
  readonly targetUserId?: string | null | undefined;
  readonly whenFiles?: ReadonlyArray<string> | undefined;
}

export interface ThreadMemoryContextEntry {
  readonly id: string;
  readonly slug: string;
  readonly summary: string;
  readonly body: string;
  readonly scope: CloudMemoryScope;
  readonly projectId: string | null;
  readonly targetUserId: string | null;
  readonly authorDisplayName: string;
  readonly whenFiles: ReadonlyArray<string>;
  readonly revision: number;
  readonly updatedAt: number;
}

export const CLOUD_MEMORY_MAX_WHEN_FILES = 16;
const MAX_WHEN_FILE_PATTERN_LEN = 120;
const MAX_SLUG_LEN = 96;

export function normalizeCloudMemorySlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LEN);
  return slug;
}

export function normalizeCloudMemoryWhenFiles(
  raw: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    let pattern = entry.trim().replaceAll("\\", "/");
    while (pattern.startsWith("./")) pattern = pattern.slice(2);
    while (pattern.startsWith("**/")) pattern = pattern.slice(3);
    if (!pattern) continue;
    if (pattern.length > MAX_WHEN_FILE_PATTERN_LEN) {
      throw new Error(
        `whenFiles pattern "${entry}" exceeds ${MAX_WHEN_FILE_PATTERN_LEN} characters.`,
      );
    }
    if (
      pattern.includes("\0") ||
      pattern.includes("\n") ||
      pattern.includes("\r") ||
      pattern.includes("..")
    ) {
      throw new Error(`Invalid whenFiles pattern "${entry}".`);
    }
    if (pattern.startsWith("/")) {
      pattern = pattern.replace(/^\/+/, "");
      if (!pattern) continue;
    }
    if (!seen.has(pattern)) {
      seen.add(pattern);
      out.push(pattern);
    }
  }
  if (out.length > CLOUD_MEMORY_MAX_WHEN_FILES) {
    throw new Error(
      `Too many whenFiles patterns (${out.length}); maximum is ${CLOUD_MEMORY_MAX_WHEN_FILES}.`,
    );
  }
  return out;
}

const globCache = new Map<string, RegExp>();

function compileGlob(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) return cached;
  let src = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        while (pattern[i + 1] === "*") i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          src += "(?:.*/)?";
        } else {
          src += ".*";
        }
      } else {
        src += "[^/]*";
      }
    } else if (ch === "?") {
      src += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      src += `\\${ch}`;
    } else {
      src += ch;
    }
  }
  src += "$";
  const regex = new RegExp(src);
  if (globCache.size >= 256) globCache.clear();
  globCache.set(pattern, regex);
  return regex;
}

export function cloudMemoryGlobMatch(pattern: string, value: string): boolean {
  return compileGlob(pattern).test(value);
}

export interface WorkspaceFileSummary {
  readonly extensions: ReadonlySet<string>;
  readonly files: ReadonlyArray<string>;
  readonly dirs: ReadonlyArray<string>;
}

export function cloudMemoryPatternMatchesWorkspace(
  pattern: string,
  workspace: WorkspaceFileSummary,
): boolean {
  if (
    pattern.startsWith("*.") &&
    !pattern.includes("/") &&
    !pattern.slice(2).includes("*") &&
    !pattern.slice(2).includes("?")
  ) {
    const wantExt = pattern.slice(1).toLowerCase();
    if (workspace.extensions.has(wantExt)) return true;
    return workspace.files.some((file) => file.toLowerCase().endsWith(wantExt));
  }

  if (pattern.endsWith("/") || pattern.endsWith("/**")) {
    const dirPattern = pattern.endsWith("/**") ? pattern.slice(0, -3) : pattern.slice(0, -1);
    if (dirPattern && !dirPattern.includes("/")) {
      if (workspace.dirs.some((dir) => cloudMemoryGlobMatch(dirPattern, dir))) return true;
      const prefix = `${dirPattern}/`;
      return workspace.files.some((file) => file.startsWith(prefix));
    }
  }

  const hasSlash = pattern.includes("/");
  for (const file of workspace.files) {
    if (cloudMemoryGlobMatch(pattern, file)) return true;
    if (!hasSlash) {
      const slash = file.lastIndexOf("/");
      if (slash >= 0 && cloudMemoryGlobMatch(pattern, file.slice(slash + 1))) return true;
    }
  }
  if (!hasSlash) {
    for (const dir of workspace.dirs) {
      if (cloudMemoryGlobMatch(pattern, dir)) return true;
    }
  }
  return false;
}

export function cloudMemoryMatchesWorkspace(
  whenFiles: ReadonlyArray<string>,
  workspace: WorkspaceFileSummary | null,
): boolean {
  if (whenFiles.length === 0) return true;
  if (!workspace) return false;
  return whenFiles.some((pattern) => cloudMemoryPatternMatchesWorkspace(pattern, workspace));
}
