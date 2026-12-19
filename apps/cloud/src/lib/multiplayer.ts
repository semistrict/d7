import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  type MessageAuthorAttribution,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { formatPairwiseUserLabel } from "./bouncer-config.ts";
import { decryptJson, encryptJson } from "./crypto.ts";

export type ThreadOrgRole = "none" | "view" | "collaborate";
export type ThreadGrantRole = "view" | "collaborate";
export type ThreadAccessRole = "owner" | "collaborate" | "view" | "none";

export interface ThreadMemberGrant {
  readonly userId: string;
  readonly role: ThreadGrantRole;
}

export interface ForeignClientScope {
  readonly principalUserId: string;
  displayName: string;
  avatarUrl: string | null;
  readonly threadId: string;
  role: "view" | "collaborate";
}

export interface ForeignAttachAuthClaims {
  readonly v: 1;
  readonly orgId: string;
  readonly ownerUserId: string;
  readonly principalUserId: string;
  readonly threadId: string;
  readonly exp: number;
}

const FOREIGN_ATTACH_TOKEN_PURPOSE = "dockyard7-foreign-ws";
const FOREIGN_ATTACH_TOKEN_TTL_MS = 60_000;
export const FOREIGN_COLLABORATOR_ATTACHMENTS_UNSUPPORTED_ERROR =
  "Attachments from collaborators are not yet supported on shared threads.";

const COLLABORATOR_PREFIX_RE = /^\[From [^\]]+\]:\r?\n/;

const encodeThreadShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadShell));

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

export function isThreadOrgRole(value: unknown): value is ThreadOrgRole {
  return value === "none" || value === "view" || value === "collaborate";
}

export function isThreadGrantRole(value: unknown): value is ThreadGrantRole {
  return value === "view" || value === "collaborate";
}

export function normalizeThreadOrgRole(
  orgRole: unknown,
  legacyVisibility?: unknown,
): ThreadOrgRole {
  if (isThreadOrgRole(orgRole)) return orgRole;
  if (legacyVisibility === "org") return "view";
  return "none";
}

const ACCESS_RANK: Readonly<Record<ThreadAccessRole, number>> = {
  none: 0,
  view: 1,
  collaborate: 2,
  owner: 3,
};

export function resolveThreadAccessRole(input: {
  readonly userId: string;
  readonly ownerUserId: string;
  readonly isActiveOrgMember: boolean;
  readonly canCollaborate?: boolean;
  readonly orgRole: ThreadOrgRole;
  readonly grantRole?: ThreadGrantRole | null;
}): ThreadAccessRole {
  if (!input.userId || !input.ownerUserId) return "none";
  if (input.userId === input.ownerUserId) return "owner";
  if (!input.isActiveOrgMember) return "none";
  let best: ThreadAccessRole = input.orgRole;
  if (input.grantRole && ACCESS_RANK[input.grantRole] > ACCESS_RANK[best]) {
    best = input.grantRole;
  }
  if (best === "collaborate" && input.canCollaborate === false) {
    return "view";
  }
  return best;
}

export function normalizeThreadMemberGrants(
  grants: ReadonlyArray<{ readonly userId?: unknown; readonly role?: unknown }> | undefined,
  legacyGranteeUserIds: ReadonlyArray<unknown> | undefined,
  ownerUserId: string,
): Array<ThreadMemberGrant> {
  const byUser = new Map<string, ThreadGrantRole>();
  if (Array.isArray(grants)) {
    for (const entry of grants) {
      if (!entry || typeof entry.userId !== "string") continue;
      const uid = entry.userId.trim();
      if (!uid || uid === ownerUserId) continue;
      const role: ThreadGrantRole = entry.role === "collaborate" ? "collaborate" : "view";
      const prev = byUser.get(uid);
      if (!prev || ACCESS_RANK[role] > ACCESS_RANK[prev]) {
        byUser.set(uid, role);
      }
    }
  } else if (Array.isArray(legacyGranteeUserIds)) {
    for (const raw of legacyGranteeUserIds) {
      if (typeof raw !== "string") continue;
      const uid = raw.trim();
      if (!uid || uid === ownerUserId) continue;
      if (!byUser.has(uid)) {
        byUser.set(uid, "view");
      }
    }
  }
  return [...byUser.entries()]
    .map(([userId, role]) => ({ userId, role }))
    .toSorted((a, b) => a.userId.localeCompare(b.userId));
}

export const FOREIGN_THREAD_SCOPED_VIEW_RPCS: ReadonlySet<string> = new Set([
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
  ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
  ORCHESTRATION_V2_WS_METHODS.getTurnItem,
  ORCHESTRATION_V2_WS_METHODS.searchThread,
  ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
  WS_METHODS.previewList,
]);

export const FOREIGN_WORKSPACE_SCOPED_VIEW_RPCS: ReadonlySet<string> = new Set([
  WS_METHODS.projectsReadFile,
  WS_METHODS.projectsListEntries,
  WS_METHODS.projectsSearchEntries,
  WS_METHODS.projectsSearchContents,
  WS_METHODS.vcsRefreshStatus,
  WS_METHODS.vcsRefreshBranch,
  WS_METHODS.subscribeVcsStatus,
  WS_METHODS.subscribeVcsBranch,
  WS_METHODS.reviewGetBranchCommits,
  WS_METHODS.reviewGetDiffPreview,
  WS_METHODS.reviewGetDiffFileContents,
]);

export const FOREIGN_VIEW_ALLOWED_RPCS: ReadonlySet<string> = new Set([
  ...FOREIGN_THREAD_SCOPED_VIEW_RPCS,
  ...FOREIGN_WORKSPACE_SCOPED_VIEW_RPCS,
]);

export const FOREIGN_COLLABORATE_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  "message.dispatch",
  "run.interrupt",
  "runtime-request.respond",
  "thread.user-input.dismiss",
  "queued-message.promote-to-steer",
  "queue.resume",
  "queued-run.start",
  "queued-run.reorder",
  "queued-run.cancel",
  "queued-run.edit",
]);

const RELATIVE_PATH_FIELD_KEYS = [
  "relativePath",
  "filePath",
  "path",
  "directoryPath",
  "oldPath",
  "newPath",
] as const;

const FOREIGN_DISPATCH_STRIPPED_FIELDS = [
  "modelSelection",
  "freshContext",
  "scheduledTaskId",
  "senderThreadId",
  "linkedSender",
  "guestMessageId",
  "titleSeed",
  "outputSchema",
  "delegatedCompletion",
  "notification",
  "idleCompaction",
] as const;

function extractStr(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

export function isWorkspacePathContainedInThread(
  rawPath: string | null | undefined,
  threadId: string,
): boolean {
  if (!rawPath || !threadId) return false;
  if (rawPath.includes("\0") || rawPath.includes("\\")) return false;
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/")) return false;
  const normalized: Array<string> = [];
  for (const seg of trimmed.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return false;
    normalized.push(seg);
  }
  return (
    normalized.length >= 3 &&
    normalized[0] === "workspace" &&
    normalized[1] === "threads" &&
    normalized[2] === threadId
  );
}

export function isSafeRelativeSubpath(
  raw: string,
  options?: { readonly allowEmpty?: boolean },
): boolean {
  if (raw.includes("\0")) return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return Boolean(options?.allowEmpty);
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return false;
  }
  for (const seg of trimmed.split(/[/\\]/)) {
    if (seg === "..") return false;
  }
  return true;
}

export function isAllowedForeignHttpPath(pathname: string): boolean {
  if (!pathname || pathname.includes("\0") || pathname.includes("\\")) return false;
  if (!pathname.startsWith("/api/assets/") && !pathname.startsWith("/attachments/")) {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return false;
  return !decoded.split("/").some((seg) => seg === "..");
}

export function isAttachmentOwnedByThread(
  record: { readonly threadId: string | null },
  expectedThreadId: string,
  attachmentIdOrStem: string,
): boolean {
  if (!expectedThreadId) return false;
  return record.threadId !== null
    ? record.threadId === expectedThreadId
    : attachmentIdOrStem.startsWith(`${expectedThreadId}-`);
}

export type ForeignRpcAuthResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * Authoritative owner-hub RPC security boundary for `foreignScope` clients.
 * Enforces strict thread scoping, workspace containment, relative path safety,
 * read-only view allowlist, and collaborator command allowlist.
 */
export function authorizeForeignRpcRequest(
  scope: Pick<ForeignClientScope, "threadId" | "role">,
  tag: string,
  payload: unknown,
): ForeignRpcAuthResult {
  const obj =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};

  const directThreadId = extractStr(obj, "threadId");
  if (directThreadId && directThreadId !== scope.threadId) {
    return {
      ok: false,
      reason: `Forbidden: foreign attachment is scoped to thread '${scope.threadId}'.`,
    };
  }

  let hasContainedWorkspacePath = false;
  for (const key of ["cwd", "workspaceRoot"] as const) {
    if (!(key in obj) || obj[key] === undefined || obj[key] === null) continue;
    const raw = obj[key];
    if (typeof raw !== "string" || !isWorkspacePathContainedInThread(raw, scope.threadId)) {
      return {
        ok: false,
        reason: `Forbidden: workspace path must stay within '/workspace/threads/${scope.threadId}'.`,
      };
    }
    hasContainedWorkspacePath = true;
  }

  for (const key of RELATIVE_PATH_FIELD_KEYS) {
    if (!(key in obj) || obj[key] === undefined || obj[key] === null) continue;
    const raw = obj[key];
    if (
      typeof raw !== "string" ||
      !isSafeRelativeSubpath(raw, { allowEmpty: key === "directoryPath" })
    ) {
      return {
        ok: false,
        reason: `Forbidden: invalid path in '${key}'.`,
      };
    }
  }

  if (tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
    if (scope.role !== "collaborate") {
      return {
        ok: false,
        reason: "Forbidden: view-only access to this shared thread.",
      };
    }
    const cmdType = extractStr(obj, "type") ?? "";
    if (!FOREIGN_COLLABORATE_ALLOWED_COMMANDS.has(cmdType)) {
      return {
        ok: false,
        reason: `Forbidden: command '${cmdType || "unknown"}' is not permitted for collaborators.`,
      };
    }
    if (directThreadId !== scope.threadId) {
      return {
        ok: false,
        reason: `Forbidden: command must target thread '${scope.threadId}'.`,
      };
    }
    if (
      (cmdType === "message.dispatch" || cmdType === "queued-run.edit") &&
      Array.isArray(obj.attachments) &&
      obj.attachments.length > 0
    ) {
      return {
        ok: false,
        reason: FOREIGN_COLLABORATOR_ATTACHMENTS_UNSUPPORTED_ERROR,
      };
    }
    return { ok: true };
  }

  if (FOREIGN_THREAD_SCOPED_VIEW_RPCS.has(tag)) {
    if (directThreadId !== scope.threadId) {
      return {
        ok: false,
        reason: `Forbidden: RPC '${tag}' must target thread '${scope.threadId}'.`,
      };
    }
    return { ok: true };
  }

  if (FOREIGN_WORKSPACE_SCOPED_VIEW_RPCS.has(tag)) {
    if (!hasContainedWorkspacePath) {
      return {
        ok: false,
        reason: `Forbidden: RPC '${tag}' requires a workspace path under '/workspace/threads/${scope.threadId}'.`,
      };
    }
    return { ok: true };
  }

  return {
    ok: false,
    reason: `Forbidden: RPC '${tag}' is not permitted on a shared thread attachment.`,
  };
}

function normalizeAuthorField(
  author: {
    readonly userId: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
  },
  rawText: string,
): MessageAuthorAttribution {
  const userId = author.userId.trim().slice(0, 128) || "unknown";
  const displayName = (author.displayName.trim() || userId).slice(0, 128);
  const trimmedAvatar = author.avatarUrl?.trim() ?? "";
  const avatarUrl = trimmedAvatar.length > 0 ? trimmedAvatar.slice(0, 2048) : null;
  return {
    userId,
    displayName,
    avatarUrl,
    text: rawText,
  };
}

function stripContextFields(
  rawContext: unknown,
  stripGuest: boolean,
): {
  readonly rest: Record<string, unknown>;
  readonly records: ReadonlyArray<unknown>;
  readonly hadContext: boolean;
} {
  if (!rawContext || typeof rawContext !== "object" || Array.isArray(rawContext)) {
    return { rest: {}, records: [], hadContext: false };
  }
  const copy: Record<string, unknown> = { ...(rawContext as Record<string, unknown>) };
  delete copy.author;
  if (stripGuest) {
    delete copy.guest;
  }
  const records = Array.isArray(copy.records) ? copy.records : [];
  return { rest: copy, records, hadContext: true };
}

/**
 * Strips spoofed `context.author` (and collaborator system/owner fields + `context.guest`),
 * forces user/web creation metadata on foreign collaborator commands, prefixes collaborator text
 * with `[From <name>]:\n`, and stamps server-verified `context.author`.
 */
export function prepareMultiplayerDispatchCommand(input: {
  readonly payload: unknown;
  readonly foreignScope: Pick<
    ForeignClientScope,
    "principalUserId" | "displayName" | "avatarUrl"
  > | null;
  readonly ownerAuthor: {
    readonly userId: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
  } | null;
  readonly isSharedThread: boolean;
}): unknown {
  if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) {
    return input.payload;
  }
  const obj = input.payload as Record<string, unknown>;
  const cmdType = extractStr(obj, "type");
  if (cmdType !== "message.dispatch" && cmdType !== "queued-run.edit") {
    return input.payload;
  }

  const next: Record<string, unknown> = { ...obj };
  const stripped = stripContextFields(next.context, input.foreignScope !== null);
  if (stripped.hadContext) {
    next.context = { ...stripped.rest, version: 1, records: stripped.records };
  }

  if (input.foreignScope) {
    if (Array.isArray(next.attachments) && next.attachments.length > 0) {
      throw new Error(FOREIGN_COLLABORATOR_ATTACHMENTS_UNSUPPORTED_ERROR);
    }
    for (const field of FOREIGN_DISPATCH_STRIPPED_FIELDS) {
      delete next[field];
    }
    next.createdBy = "user";
    next.creationSource = "web";

    const rawText = typeof next.text === "string" ? next.text : "";
    const author = normalizeAuthorField(
      {
        userId: input.foreignScope.principalUserId,
        displayName: input.foreignScope.displayName,
        avatarUrl: input.foreignScope.avatarUrl,
      },
      rawText,
    );
    if (rawText.trim().length > 0) {
      next.text = `[From ${author.displayName}]:\n${rawText}`;
    }
    next.context = {
      ...stripped.rest,
      version: 1,
      records: stripped.records,
      author,
    };
    return next;
  }

  if (input.isSharedThread && input.ownerAuthor) {
    const rawText = typeof next.text === "string" ? next.text : "";
    const author = normalizeAuthorField(input.ownerAuthor, rawText);
    next.context = {
      ...stripped.rest,
      version: 1,
      records: stripped.records,
      author,
    };
  }

  return next;
}

export async function signForeignAttachToken(
  secret: string,
  input: {
    readonly orgId: string;
    readonly ownerUserId: string;
    readonly principalUserId: string;
    readonly threadId: string;
    readonly ttlMs?: number;
  },
): Promise<string> {
  const claims: ForeignAttachAuthClaims = {
    v: 1,
    orgId: input.orgId,
    ownerUserId: input.ownerUserId,
    principalUserId: input.principalUserId,
    threadId: input.threadId,
    exp: Date.now() + (input.ttlMs ?? FOREIGN_ATTACH_TOKEN_TTL_MS),
  };
  return encryptJson(secret, FOREIGN_ATTACH_TOKEN_PURPOSE, claims);
}

export async function verifyForeignAttachToken(
  secret: string,
  token: string,
  expected: {
    readonly orgId: string;
    readonly ownerUserId: string;
    readonly principalUserId: string;
    readonly threadId: string;
  },
): Promise<boolean> {
  if (!token) return false;
  const claims = await decryptJson<ForeignAttachAuthClaims>(
    secret,
    FOREIGN_ATTACH_TOKEN_PURPOSE,
    token,
  );
  if (!claims || claims.v !== 1) return false;
  if (claims.exp <= Date.now()) return false;
  return (
    claims.orgId === expected.orgId &&
    claims.ownerUserId === expected.ownerUserId &&
    claims.principalUserId === expected.principalUserId &&
    claims.threadId === expected.threadId
  );
}

const SECRET_TOKEN_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}\b/gi,
  /-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----/g,
];

function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

const MAX_FORK_TRANSCRIPT_MESSAGES = 40;
const MAX_FORK_TRANSCRIPT_BYTES = 32 * 1024;

/**
 * Extracts a sanitized user+assistant conversation transcript for safe cross-user forks.
 * Never includes tool outputs, environment variables, attachments, or secret-like tokens.
 */
export function buildSanitizedForkTranscript(input: {
  readonly title: string;
  readonly messages?: ReadonlyArray<unknown> | null;
  readonly fallbackSearchText?: string | null;
}): string | null {
  const lines: Array<string> = [];
  if (Array.isArray(input.messages)) {
    const humanAndAi: Array<{ readonly speaker: string; readonly text: string }> = [];
    for (const raw of input.messages) {
      if (!raw || typeof raw !== "object") continue;
      const msg = raw as Record<string, unknown>;
      const role = msg.role;
      if (role !== "user" && role !== "assistant") continue;
      const ctx =
        msg.context && typeof msg.context === "object"
          ? (msg.context as Record<string, unknown>)
          : null;
      const author =
        ctx?.author && typeof ctx.author === "object"
          ? (ctx.author as Record<string, unknown>)
          : null;
      const rawText =
        role === "user" && typeof author?.text === "string"
          ? author.text
          : typeof msg.text === "string"
            ? msg.text
            : "";
      const cleaned = redactSecrets(rawText).trim();
      if (!cleaned) continue;
      const speaker =
        role === "assistant"
          ? "Assistant"
          : typeof author?.displayName === "string" && author.displayName.trim()
            ? author.displayName.trim()
            : "User";
      humanAndAi.push({ speaker, text: cleaned });
    }
    const recent = humanAndAi.slice(-MAX_FORK_TRANSCRIPT_MESSAGES);
    for (const entry of recent) {
      lines.push(`${entry.speaker}: ${entry.text}`);
    }
  }

  if (lines.length === 0 && input.fallbackSearchText?.trim()) {
    lines.push(redactSecrets(input.fallbackSearchText.trim()));
  }

  if (lines.length === 0) return null;

  const header = `Forked conversation context from shared thread "${input.title.trim() || "Shared thread"}" (sanitized user & assistant turns only):\n\n`;
  let body = "";
  const budget = MAX_FORK_TRANSCRIPT_BYTES - header.length;
  for (const line of lines) {
    const chunk = body.length === 0 ? line : `\n\n${line}`;
    if (body.length + chunk.length > budget) {
      const remaining = budget - body.length;
      if (remaining > 64) {
        body += chunk.slice(0, remaining - 3) + "...";
      }
      break;
    }
    body += chunk;
  }
  return body.length > 0 ? `${header}${body}` : null;
}

const VALID_SHELL_STATUSES = new Set([
  "idle",
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

/**
 * Synthesizes a contract-valid `OrchestrationV2ThreadShell` fallback when a shared thread row
 * in `OrgDO` has metadata but no cached `shell_json` yet.
 */
export function synthesizeSharedThreadShell(input: {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly liveStatus: string;
  readonly updatedAt: number;
}): Record<string, unknown> {
  const safeMs =
    Number.isFinite(input.updatedAt) && input.updatedAt > 0 ? input.updatedAt : Date.now();
  const utc = DateTime.makeUnsafe(safeMs);
  const status = VALID_SHELL_STATUSES.has(input.liveStatus)
    ? (input.liveStatus as OrchestrationV2ThreadShell["status"])
    : "idle";
  const threadId = ThreadId.make(input.threadId);
  const providerInstanceId = ProviderInstanceId.make("opencode");
  const shell: OrchestrationV2ThreadShell = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make(input.projectId || "unknown"),
    title: input.title.trim() || "Shared thread",
    providerInstanceId,
    modelSelection: {
      instanceId: providerInstanceId,
      model: "workers-ai/@cf/zai-org/glm-4.7-flash",
    },
    runtimeMode: "auto",
    interactionMode: "default",
    branch: input.branch?.trim() ? input.branch.trim() : null,
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [providerInstanceId],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: utc,
    updatedAt: utc,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  };
  return encodeThreadShell(shell) as Record<string, unknown>;
}
