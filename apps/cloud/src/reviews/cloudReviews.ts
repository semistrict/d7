import {
  DEFAULT_CLOUD_REVIEWER,
  type CloudFindingDecision,
  type CloudFindingKind,
  type CloudFindingQuickAction,
  type CloudFindingSeverity,
  type CloudFindingVerdict,
  type CloudReview,
  type CloudReviewActorKind,
  type CloudReviewBatchCommentInput,
  type CloudReviewCounts,
  type CloudReviewDefaultReviewer,
  type CloudReviewDetail,
  type CloudReviewEvent,
  type CloudReviewFinding,
  type CloudReviewLocation,
  type CloudReviewResponse,
  type CloudReviewReviewer,
  type CloudReviewState,
  type CloudReviewSubmissionVerdict,
  type CloudReviewWalkthrough,
  type CloudReviewWalkthroughHunk,
  type CloudReviewWalkthroughStep,
} from "@t3tools/contracts/cloudReviews";
import { randomToken } from "../lib/crypto.ts";
import type { WorkstreamShard } from "../workstreams/lunora.ts";

const MAX_TITLE_CHARS = 240;
const MAX_INSTRUCTIONS_CHARS = 8_000;
const MAX_USER_GUIDANCE_BYTES = 32 * 1024;
const MAX_SUMMARY_CHARS = 4_000;
const MAX_FINDING_TITLE_CHARS = 120;
const MAX_FINDING_SUMMARY_CHARS = 8_000;
const MAX_REPORT_MARKDOWN_CHARS = 64_000;
const MAX_EXCERPT_CHARS = 4_000;
const MAX_RESPONSE_BODY_CHARS = 16_000;
const MAX_REASON_CHARS = 2_000;
const MAX_EVENTS = 500;
const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 30;
const SETTINGS_DOC_ID = "default";
const FORBIDDEN_PREFIX = "CLOUD_REVIEW_FORBIDDEN:";

export function createCloudReviewForbiddenError(message: string): Error {
  return new Error(`${FORBIDDEN_PREFIX}${message}`);
}

export function isCloudReviewForbiddenError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith(FORBIDDEN_PREFIX);
}

export function stripCloudReviewErrorPrefix(error: Error): string {
  return error.message.startsWith(FORBIDDEN_PREFIX)
    ? error.message.slice(FORBIDDEN_PREFIX.length)
    : error.message;
}

const UNRESOLVED_DECISIONS = new Set<CloudFindingDecision>(["open", "accepted"]);

export interface CloudReviewActor {
  readonly kind: CloudReviewActorKind;
  readonly userId?: string | null | undefined;
  readonly displayName?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly threadId?: string | null | undefined;
}

export interface CloudReviewRequestInput {
  readonly title: string;
  readonly instructions?: string | null | undefined;
  readonly userGuidance?: string | null | undefined;
  readonly userGuidanceTruncated?: boolean | null | undefined;
  readonly projectId?: string | null | undefined;
  readonly localProjectId?: string | null | undefined;
  readonly repo?: string | null | undefined;
  readonly branch?: string | null | undefined;
  readonly base?: string | null | undefined;
  readonly head?: string | null | undefined;
  readonly snapshotOf?: string | null | undefined;
  readonly implementerModel?: string | null | undefined;
  readonly requestedThreadId?: string | null | undefined;
  readonly implementerThreadId?: string | null | undefined;
  readonly environmentId?: string | null | undefined;
  readonly workstreamId?: string | null | undefined;
}

export interface CloudReviewFindingInput {
  readonly kind?: string | undefined;
  readonly title?: string | undefined;
  readonly short_summary?: string | undefined;
  readonly summary?: string | undefined;
  readonly failureScenario?: string | undefined;
  readonly failure_scenario?: string | undefined;
  readonly category?: string | undefined;
  readonly severity?: string | undefined;
  readonly verdict?: string | null | undefined;
  readonly file?: string | undefined;
  readonly line?: number | undefined;
  readonly locations?:
    | ReadonlyArray<{
        readonly path?: string | undefined;
        readonly startLine?: number | undefined;
        readonly start_line?: number | undefined;
        readonly endLine?: number | undefined;
        readonly end_line?: number | undefined;
        readonly excerpt?: string | undefined;
      }>
    | undefined;
}

export interface CloudReviewTriageMutation {
  readonly findingIds: ReadonlyArray<number>;
  readonly decision?: CloudFindingDecision | undefined;
  readonly quickAction?: CloudFindingQuickAction | undefined;
  readonly reason?: string | undefined;
  readonly commit?: string | undefined;
  readonly where?: string | undefined;
  readonly notes?: string | undefined;
  readonly evidence?: string | undefined;
}

export interface CloudReviewWalkthroughInput {
  readonly overview?: string | undefined;
  readonly otherSummary?: string | undefined;
  readonly other_summary?: string | undefined;
  readonly steps: ReadonlyArray<{
    readonly title: string;
    readonly kind?: string | undefined;
    readonly narrative?: string | undefined;
    readonly hunks?:
      | ReadonlyArray<{
          readonly hunkId?: string | undefined;
          readonly hunk_id?: string | undefined;
          readonly path?: string | undefined;
          readonly startLine?: number | undefined;
          readonly line_start?: number | undefined;
          readonly endLine?: number | undefined;
          readonly line_end?: number | undefined;
          readonly note?: string | undefined;
          readonly diff?: string | undefined;
          readonly movedFrom?: string | undefined;
          readonly moved_from?: string | undefined;
          readonly folds?:
            | ReadonlyArray<{
                readonly startLine?: number | undefined;
                readonly start_line?: number | undefined;
                readonly endLine?: number | undefined;
                readonly end_line?: number | undefined;
                readonly reason?: string | undefined;
              }>
            | undefined;
        }>
      | undefined;
  }>;
  readonly otherHunks?: ReadonlyArray<CloudReviewWalkthroughHunk> | undefined;
}

type StoredCloudReviewRow = {
  readonly id: string;
  readonly number: number;
  readonly project_id: string | null;
  readonly repo: string | null;
  readonly branch: string | null;
  readonly base: string | null;
  readonly head: string | null;
  readonly snapshot_of: string | null;
  readonly title: string;
  readonly instructions: string | null;
  readonly user_guidance: string | null;
  readonly user_guidance_truncated: number | null;
  readonly summary: string | null;
  readonly state: string;
  readonly model: string | null;
  readonly implementer_model: string | null;
  readonly requested_thread_id: string | null;
  readonly implementer_thread_id: string | null;
  readonly environment_id: string | null;
  readonly workstream_id: string | null;
  readonly requested_by_user_id: string | null;
  readonly requested_by_display_name: string | null;
  readonly requested_by_avatar_url: string | null;
  readonly walkthrough_steps: number | null;
  readonly reviewers_json: string;
  readonly findings_json: string;
  readonly responses_json: string;
  readonly events_json: string;
  readonly requested_at: number;
  readonly updated_at: number;
  readonly closed_at: number | null;
  readonly sync_revision: number;
};

type StoredWalkthroughRow = {
  readonly id: string;
  readonly review_id: string;
  readonly walkthrough_json: string;
  readonly updated_at: number;
};

type StoredSettingsRow = {
  readonly id: string;
  readonly default_reviewer_json: string | null;
  readonly updated_at: number;
};

function normalizeReviewRepo(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;
  const sshMatch = /^[^@\s]+@([^:\s/]+):(.+)$/.exec(value);
  if (sshMatch) {
    value = `${sshMatch[1]}/${sshMatch[2]}`;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    try {
      const parsed = new URL(value);
      value = `${parsed.host}${parsed.pathname}`;
    } catch {
      return null;
    }
  }
  value = value
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+/, "")
    .toLowerCase();
  return value.includes("/") ? value : null;
}

function repoMatches(stored: string | null | undefined, filter: string): boolean {
  const normStored = normalizeReviewRepo(stored);
  const normFilter = normalizeReviewRepo(filter);
  if (!normStored || !normFilter) return false;
  if (normStored === normFilter) return true;
  // Allow matching `owner/repo` against `github.com/owner/repo` and vice versa.
  const storedTail = normStored.split("/").slice(-2).join("/");
  const filterTail = normFilter.split("/").slice(-2).join("/");
  return (
    (normStored.split("/").length === 2 || normFilter.split("/").length === 2) &&
    storedTail === filterTail
  );
}

function cleanStr(value: string | null | undefined, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxChars) : undefined;
}

function parseJsonArray<T>(raw: string | null | undefined): Array<T> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as Array<T>) : [];
  } catch {
    return [];
  }
}

function normalizeState(raw: string | null | undefined): CloudReviewState {
  switch (raw) {
    case "in_progress":
    case "done":
    case "failed":
    case "cancelled":
    case "closed":
      return raw;
    default:
      return "requested";
  }
}

const utf8Encoder = new TextEncoder();

function cleanUserGuidance(
  value: string | null | undefined,
  truncatedHint: boolean | null | undefined,
): { readonly text: string | null; readonly truncated: boolean | null } {
  if (typeof value !== "string") return { text: null, truncated: null };
  const trimmed = value.trim();
  if (trimmed.length === 0) return { text: null, truncated: null };
  if (utf8Encoder.encode(trimmed).byteLength <= MAX_USER_GUIDANCE_BYTES) {
    return { text: trimmed, truncated: truncatedHint === true };
  }
  const trailer =
    "\n\n[... truncated to fit the 32 KB limit; use t3_thread_read on the implementer thread to inspect the full user guidance ...]";
  const maxBodyBytes = Math.max(
    0,
    MAX_USER_GUIDANCE_BYTES - utf8Encoder.encode(trailer).byteLength,
  );
  let bytes = 0;
  let endIndex = 0;
  for (const ch of trimmed) {
    const chBytes = utf8Encoder.encode(ch).byteLength;
    if (bytes + chBytes > maxBodyBytes) break;
    bytes += chBytes;
    endIndex += ch.length;
  }
  return { text: `${trimmed.slice(0, endIndex)}${trailer}`, truncated: true };
}

function normalizeFindingKind(raw: string | null | undefined): CloudFindingKind {
  const cleaned = (raw ?? "").trim().toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  if (
    cleaned === "deviation" ||
    cleaned === "deviations" ||
    cleaned === "scope" ||
    cleaned === "scope_creep" ||
    cleaned === "requirement_deviation" ||
    cleaned === "requirements_deviation" ||
    cleaned === "unrequested" ||
    cleaned === "creative_interpretation"
  ) {
    return "deviation";
  }
  if (
    cleaned === "shortcut" ||
    cleaned === "shortcuts" ||
    cleaned === "workaround" ||
    cleaned === "workarounds" ||
    cleaned === "craft" ||
    cleaned === "ownership" ||
    cleaned === "hack" ||
    cleaned === "hacks" ||
    cleaned === "inelegant" ||
    cleaned === "refactor" ||
    cleaned === "refactoring" ||
    cleaned === "tech_debt" ||
    cleaned === "technical_debt" ||
    cleaned === "code_smell"
  ) {
    return "shortcut";
  }
  return "code";
}

function normalizeSeverity(
  raw: string | null | undefined,
  kind: CloudFindingKind = "code",
): CloudFindingSeverity {
  const cleaned = (raw ?? "").trim().toLowerCase().replaceAll("-", "_");
  if (cleaned === "important" || cleaned === "critical" || cleaned === "high") return "important";
  if (cleaned === "pre_existing" || cleaned === "preexisting") return "pre_existing";
  if (!cleaned && (kind === "deviation" || kind === "shortcut")) return "important";
  return "nit";
}

function normalizeVerdict(raw: string | null | undefined): CloudFindingVerdict | undefined {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (cleaned === "confirmed") return "confirmed";
  if (cleaned === "plausible") return "plausible";
  return undefined;
}

export function normalizeDecisionAlias(
  raw: string | null | undefined,
): CloudFindingDecision | null {
  const cleaned = (raw ?? "").trim().toLowerCase().replaceAll("-", "_");
  switch (cleaned) {
    case "open":
    case "reopen":
      return "open";
    case "accept":
    case "accepted":
      return "accepted";
    case "dismiss":
    case "dismissed":
    case "reject":
    case "rejected":
      return "dismissed";
    case "wont_fix":
    case "wontfix":
      return "wont_fix";
    case "defer":
    case "deferred":
      return "deferred";
    case "fix":
    case "fixed":
      return "fixed";
    case "invalid":
      return "invalid";
    default:
      return null;
  }
}

function computeCounts(
  findings: ReadonlyArray<CloudReviewFinding>,
  responses: ReadonlyArray<CloudReviewResponse>,
): CloudReviewCounts {
  let important = 0;
  let preExisting = 0;
  let nits = 0;
  let deviations = 0;
  let shortcuts = 0;
  let open = 0;
  let accepted = 0;
  for (const finding of findings) {
    // Keep severity totals inclusive of non-code kinds so clients that predate them still see non-zero counts.
    if (finding.severity === "important") important += 1;
    else if (finding.severity === "pre_existing") preExisting += 1;
    else nits += 1;
    if (finding.kind === "deviation") deviations += 1;
    else if (finding.kind === "shortcut") shortcuts += 1;
    if (finding.decision === "open") open += 1;
    else if (finding.decision === "accepted") accepted += 1;
  }
  return {
    important,
    preExisting,
    nits,
    ...(deviations > 0 ? { deviations } : {}),
    ...(shortcuts > 0 ? { shortcuts } : {}),
    open,
    accepted,
    responses: responses.length,
  };
}

function shouldAutoClose(
  state: CloudReviewState,
  reviewers: ReadonlyArray<CloudReviewReviewer>,
  findings: ReadonlyArray<CloudReviewFinding>,
): boolean {
  if (state === "closed" || state === "cancelled") return false;
  if (reviewers.length === 0) return false;
  const anyActive = reviewers.some((r) => r.state === "in_progress");
  if (anyActive) return false;
  const anyDone = reviewers.some((r) => r.state === "done");
  if (!anyDone) return false;
  return findings.every((f) => !UNRESOLVED_DECISIONS.has(f.decision));
}

function appendEvent(
  events: ReadonlyArray<CloudReviewEvent>,
  type: string,
  summary: string,
  actor: CloudReviewActor,
  now: number,
): Array<CloudReviewEvent> {
  const nextId = events.length > 0 ? events[events.length - 1]!.id + 1 : 1;
  const actorUserId = cleanStr(actor.userId, 128);
  const actorDisplayName = cleanStr(actor.displayName, 128);
  const actorModel = cleanStr(actor.model, 160);
  const actorThreadId = cleanStr(actor.threadId, 256);
  const entry: CloudReviewEvent = {
    id: nextId,
    type,
    actorKind: actor.kind,
    summary: summary.slice(0, 500),
    createdAt: now,
    ...(actorUserId ? { actorUserId } : {}),
    ...(actorDisplayName ? { actorDisplayName } : {}),
    ...(actorModel ? { actorModel } : {}),
    ...(actorThreadId ? { actorThreadId } : {}),
  };
  const next = [...events, entry];
  return next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next;
}

function reviewSelectSql(whereClause = ""): string {
  return `SELECT
    id,
    json_extract(__doc__, '$.number') AS number,
    json_extract(__doc__, '$.project_id') AS project_id,
    json_extract(__doc__, '$.repo') AS repo,
    json_extract(__doc__, '$.branch') AS branch,
    json_extract(__doc__, '$.base') AS base,
    json_extract(__doc__, '$.head') AS head,
    json_extract(__doc__, '$.snapshot_of') AS snapshot_of,
    json_extract(__doc__, '$.title') AS title,
    json_extract(__doc__, '$.instructions') AS instructions,
    json_extract(__doc__, '$.user_guidance') AS user_guidance,
    json_extract(__doc__, '$.user_guidance_truncated') AS user_guidance_truncated,
    json_extract(__doc__, '$.summary') AS summary,
    json_extract(__doc__, '$.state') AS state,
    json_extract(__doc__, '$.model') AS model,
    json_extract(__doc__, '$.implementer_model') AS implementer_model,
    json_extract(__doc__, '$.requested_thread_id') AS requested_thread_id,
    json_extract(__doc__, '$.implementer_thread_id') AS implementer_thread_id,
    json_extract(__doc__, '$.environment_id') AS environment_id,
    json_extract(__doc__, '$.workstream_id') AS workstream_id,
    json_extract(__doc__, '$.requested_by_user_id') AS requested_by_user_id,
    json_extract(__doc__, '$.requested_by_display_name') AS requested_by_display_name,
    json_extract(__doc__, '$.requested_by_avatar_url') AS requested_by_avatar_url,
    json_extract(__doc__, '$.walkthrough_steps') AS walkthrough_steps,
    json_extract(__doc__, '$.reviewers_json') AS reviewers_json,
    json_extract(__doc__, '$.findings_json') AS findings_json,
    json_extract(__doc__, '$.responses_json') AS responses_json,
    json_extract(__doc__, '$.events_json') AS events_json,
    json_extract(__doc__, '$.requested_at') AS requested_at,
    json_extract(__doc__, '$.updated_at') AS updated_at,
    json_extract(__doc__, '$.closed_at') AS closed_at,
    COALESCE(json_extract(__doc__, '$._commitSeq'), 0) AS sync_revision
  FROM cloudReviews ${whereClause}`;
}

function reviewSummarySelectSql(whereClause = ""): string {
  return `SELECT
    id,
    json_extract(__doc__, '$.number') AS number,
    json_extract(__doc__, '$.project_id') AS project_id,
    json_extract(__doc__, '$.repo') AS repo,
    json_extract(__doc__, '$.branch') AS branch,
    json_extract(__doc__, '$.base') AS base,
    json_extract(__doc__, '$.head') AS head,
    json_extract(__doc__, '$.snapshot_of') AS snapshot_of,
    json_extract(__doc__, '$.title') AS title,
    json_extract(__doc__, '$.instructions') AS instructions,
    NULL AS user_guidance,
    NULL AS user_guidance_truncated,
    json_extract(__doc__, '$.summary') AS summary,
    json_extract(__doc__, '$.state') AS state,
    json_extract(__doc__, '$.model') AS model,
    json_extract(__doc__, '$.implementer_model') AS implementer_model,
    json_extract(__doc__, '$.requested_thread_id') AS requested_thread_id,
    json_extract(__doc__, '$.implementer_thread_id') AS implementer_thread_id,
    json_extract(__doc__, '$.environment_id') AS environment_id,
    json_extract(__doc__, '$.workstream_id') AS workstream_id,
    json_extract(__doc__, '$.requested_by_user_id') AS requested_by_user_id,
    json_extract(__doc__, '$.requested_by_display_name') AS requested_by_display_name,
    json_extract(__doc__, '$.requested_by_avatar_url') AS requested_by_avatar_url,
    json_extract(__doc__, '$.walkthrough_steps') AS walkthrough_steps,
    json_extract(__doc__, '$.reviewers_json') AS reviewers_json,
    json_extract(__doc__, '$.findings_json') AS findings_json,
    json_extract(__doc__, '$.responses_json') AS responses_json,
    '[]' AS events_json,
    json_extract(__doc__, '$.requested_at') AS requested_at,
    json_extract(__doc__, '$.updated_at') AS updated_at,
    json_extract(__doc__, '$.closed_at') AS closed_at,
    COALESCE(json_extract(__doc__, '$._commitSeq'), 0) AS sync_revision
  FROM cloudReviews ${whereClause}`;
}

function stripReviewerReportMarkdown(
  reviewers: ReadonlyArray<CloudReviewReviewer>,
): Array<CloudReviewReviewer> {
  return reviewers.map(({ reportMarkdown: _report, ...rest }) => rest);
}

function sanitizeWalkthroughHunk(
  h: Record<string, unknown>,
  fallbackId: string,
): CloudReviewWalkthroughHunk {
  const hunkId =
    cleanStr(
      (typeof h.hunkId === "string" ? h.hunkId : undefined) ??
        (typeof h.hunk_id === "string" ? h.hunk_id : undefined),
      64,
    ) ?? fallbackId;
  const path = cleanStr(typeof h.path === "string" ? h.path : undefined, 512);
  const startLineRaw = h.startLine ?? h.line_start;
  const endLineRaw = h.endLine ?? h.line_end;
  const note = cleanStr(typeof h.note === "string" ? h.note : undefined, MAX_REASON_CHARS);
  const diff = cleanStr(typeof h.diff === "string" ? h.diff : undefined, 32_000);
  const movedFrom = cleanStr(
    (typeof h.movedFrom === "string" ? h.movedFrom : undefined) ??
      (typeof h.moved_from === "string" ? h.moved_from : undefined),
    512,
  );
  const rawFolds = Array.isArray(h.folds) ? h.folds : undefined;
  const folds = rawFolds
    ?.filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
    .filter(
      (f) =>
        typeof (f.startLine ?? f.start_line) === "number" &&
        typeof (f.endLine ?? f.end_line) === "number",
    )
    .map((f) => ({
      startLine: Math.trunc((f.startLine ?? f.start_line) as number),
      endLine: Math.trunc((f.endLine ?? f.end_line) as number),
      ...(cleanStr(typeof f.reason === "string" ? f.reason : undefined, 240)
        ? { reason: cleanStr(typeof f.reason === "string" ? f.reason : undefined, 240)! }
        : {}),
    }));
  return {
    hunkId,
    ...(path ? { path } : {}),
    ...(typeof startLineRaw === "number" && Number.isFinite(startLineRaw) && startLineRaw > 0
      ? { startLine: Math.trunc(startLineRaw) }
      : {}),
    ...(typeof endLineRaw === "number" && Number.isFinite(endLineRaw) && endLineRaw > 0
      ? { endLine: Math.trunc(endLineRaw) }
      : {}),
    ...(note ? { note } : {}),
    ...(diff ? { diff } : {}),
    ...(movedFrom ? { movedFrom } : {}),
    ...(folds && folds.length > 0 ? { folds } : {}),
  };
}

export class CloudReviews {
  private readonly sql: SqlStorage;
  private readonly shard: WorkstreamShard;
  constructor(sql: SqlStorage, shard: WorkstreamShard) {
    this.sql = sql;
    this.shard = shard;
  }

  private toSummary(orgId: string, row: StoredCloudReviewRow): CloudReview {
    const reviewers = stripReviewerReportMarkdown(
      parseJsonArray<CloudReviewReviewer>(row.reviewers_json),
    );
    const findings = parseJsonArray<CloudReviewFinding>(row.findings_json);
    const responses = parseJsonArray<CloudReviewResponse>(row.responses_json);
    const counts = computeCounts(findings, responses);
    return {
      id: row.id,
      number: Number(row.number),
      orgId,
      title: row.title,
      state: normalizeState(row.state),
      counts,
      reviewers,
      findings,
      ...(row.project_id ? { projectId: row.project_id } : {}),
      ...(row.repo ? { repo: row.repo } : {}),
      ...(row.instructions ? { instructions: row.instructions } : {}),
      ...(row.base ? { base: row.base } : {}),
      ...(row.head ? { head: row.head } : {}),
      ...(row.branch ? { branch: row.branch } : {}),
      ...(row.snapshot_of ? { snapshotOf: row.snapshot_of } : {}),
      ...(row.summary ? { summary: row.summary } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(row.implementer_model ? { implementerModel: row.implementer_model } : {}),
      ...(row.requested_at ? { requestedAt: Number(row.requested_at) } : {}),
      ...(row.updated_at ? { updatedAt: Number(row.updated_at) } : {}),
      ...(row.closed_at ? { closedAt: Number(row.closed_at) } : {}),
      ...(row.requested_thread_id ? { requestedThreadId: row.requested_thread_id } : {}),
      ...(row.implementer_thread_id ? { implementerThreadId: row.implementer_thread_id } : {}),
      ...(row.environment_id ? { environmentId: row.environment_id } : {}),
      ...(row.workstream_id ? { workstreamId: row.workstream_id } : {}),
      ...(row.requested_by_user_id ? { requestedByUserId: row.requested_by_user_id } : {}),
      ...(row.requested_by_display_name
        ? { requestedByDisplayName: row.requested_by_display_name }
        : {}),
      ...(row.requested_by_avatar_url !== null
        ? { requestedByAvatarUrl: row.requested_by_avatar_url }
        : {}),
      ...(row.walkthrough_steps && row.walkthrough_steps > 0
        ? { walkthroughSteps: Number(row.walkthrough_steps) }
        : {}),
      syncRevision: Number(row.sync_revision ?? 0),
    };
  }

  private toDetail(orgId: string, row: StoredCloudReviewRow): CloudReviewDetail {
    const base = this.toSummary(orgId, row);
    const fullReviewers = parseJsonArray<CloudReviewReviewer>(row.reviewers_json);
    const responses = parseJsonArray<CloudReviewResponse>(row.responses_json);
    const events = parseJsonArray<CloudReviewEvent>(row.events_json);
    const walkthrough = this.getWalkthroughSync(row.id);
    const userGuidance = row.user_guidance ?? undefined;
    return {
      ...base,
      ...(userGuidance !== undefined
        ? {
            userGuidance,
            userGuidanceTruncated: Boolean(row.user_guidance_truncated),
          }
        : {}),
      reviewers: fullReviewers,
      responses,
      events,
      walkthrough,
    };
  }

  private getRowSync(idOrNumber: string | number): StoredCloudReviewRow | null {
    if (typeof idOrNumber === "number" && Number.isFinite(idOrNumber) && idOrNumber > 0) {
      return (
        this.sql
          .exec<StoredCloudReviewRow>(
            reviewSelectSql("WHERE json_extract(__doc__, '$.number') = ?"),
            Math.trunc(idOrNumber),
          )
          .toArray()[0] ?? null
      );
    }
    const raw = String(idOrNumber).trim();
    if (!raw) return null;
    const direct =
      this.sql.exec<StoredCloudReviewRow>(reviewSelectSql("WHERE id = ?"), raw).toArray()[0] ??
      null;
    if (direct) return direct;
    const numMatch = /^#?(\d+)$/.exec(raw);
    if (numMatch?.[1]) {
      const num = Number.parseInt(numMatch[1], 10);
      if (Number.isFinite(num) && num > 0) {
        return (
          this.sql
            .exec<StoredCloudReviewRow>(
              reviewSelectSql("WHERE json_extract(__doc__, '$.number') = ?"),
              num,
            )
            .toArray()[0] ?? null
        );
      }
    }
    return null;
  }

  private nextReviewNumberSync(): number {
    const row = this.sql
      .exec<{ max_num: number | null }>(
        "SELECT MAX(json_extract(__doc__, '$.number')) AS max_num FROM cloudReviews",
      )
      .toArray()[0];
    const current =
      typeof row?.max_num === "number" && Number.isFinite(row.max_num) ? row.max_num : 0;
    return current + 1;
  }

  getWalkthroughSync(reviewId: string): CloudReviewWalkthrough | null {
    const row =
      this.sql
        .exec<StoredWalkthroughRow>(
          `SELECT id,
            json_extract(__doc__, '$.review_id') AS review_id,
            json_extract(__doc__, '$.walkthrough_json') AS walkthrough_json,
            json_extract(__doc__, '$.updated_at') AS updated_at
           FROM cloudReviewWalkthroughs
           WHERE json_extract(__doc__, '$.review_id') = ?`,
          reviewId,
        )
        .toArray()[0] ?? null;
    if (!row?.walkthrough_json) return null;
    try {
      return JSON.parse(row.walkthrough_json) as CloudReviewWalkthrough;
    } catch {
      return null;
    }
  }

  private settingsDocId(projectId?: string | null): string {
    const clean = cleanStr(projectId, 128);
    return clean ? `project:${clean}` : SETTINGS_DOC_ID;
  }

  private readStoredDefaultReviewerSync(docId: string): CloudReviewDefaultReviewer | null {
    const row =
      this.sql
        .exec<StoredSettingsRow>(
          `SELECT id,
            json_extract(__doc__, '$.default_reviewer_json') AS default_reviewer_json,
            json_extract(__doc__, '$.updated_at') AS updated_at
           FROM cloudReviewSettings WHERE id = ?`,
          docId,
        )
        .toArray()[0] ?? null;
    if (!row?.default_reviewer_json) return null;
    try {
      const parsed = JSON.parse(row.default_reviewer_json) as Partial<CloudReviewDefaultReviewer>;
      if (
        typeof parsed.providerInstanceId === "string" &&
        parsed.providerInstanceId.trim() &&
        typeof parsed.model === "string" &&
        parsed.model.trim()
      ) {
        return {
          providerInstanceId: parsed.providerInstanceId.trim(),
          model: parsed.model.trim(),
          ...(parsed.options && typeof parsed.options === "object" && !Array.isArray(parsed.options)
            ? { options: parsed.options }
            : {}),
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  getDefaultReviewerSync(projectId?: string | null): CloudReviewDefaultReviewer {
    const cleanProjectId = cleanStr(projectId, 128);
    if (cleanProjectId) {
      const projectOverride = this.readStoredDefaultReviewerSync(
        this.settingsDocId(cleanProjectId),
      );
      if (projectOverride) return projectOverride;
    }
    return this.readStoredDefaultReviewerSync(SETTINGS_DOC_ID) ?? DEFAULT_CLOUD_REVIEWER;
  }

  getDefaultReviewerSettingsSync(projectId?: string | null): {
    readonly defaultReviewer: CloudReviewDefaultReviewer;
    readonly inherited: boolean;
  } {
    const cleanProjectId = cleanStr(projectId, 128);
    if (cleanProjectId) {
      const projectOverride = this.readStoredDefaultReviewerSync(
        this.settingsDocId(cleanProjectId),
      );
      if (projectOverride) {
        return { defaultReviewer: projectOverride, inherited: false };
      }
      return {
        defaultReviewer:
          this.readStoredDefaultReviewerSync(SETTINGS_DOC_ID) ?? DEFAULT_CLOUD_REVIEWER,
        inherited: true,
      };
    }
    const orgSetting = this.readStoredDefaultReviewerSync(SETTINGS_DOC_ID);
    return {
      defaultReviewer: orgSetting ?? DEFAULT_CLOUD_REVIEWER,
      inherited: orgSetting === null,
    };
  }

  async setDefaultReviewer(
    config: CloudReviewDefaultReviewer | null,
    projectId?: string | null,
  ): Promise<CloudReviewDefaultReviewer> {
    const now = Date.now();
    const cleanProjectId = cleanStr(projectId, 128);
    const docId = this.settingsDocId(cleanProjectId);
    const sanitized =
      config && config.providerInstanceId.trim() && config.model.trim()
        ? {
            providerInstanceId: config.providerInstanceId.trim().slice(0, 128),
            model: config.model.trim().slice(0, 160),
            ...(config.options &&
            typeof config.options === "object" &&
            !Array.isArray(config.options)
              ? { options: config.options }
              : {}),
          }
        : null;
    const jsonValue = sanitized ? JSON.stringify(sanitized) : null;
    const existing = this.sql
      .exec<{ id: string }>("SELECT id FROM cloudReviewSettings WHERE id = ?", docId)
      .toArray()[0];
    await this.shard.write(async (db) => {
      if (existing) {
        await db.patch("cloudReviewSettings", docId, {
          project_id: cleanProjectId,
          default_reviewer_json: jsonValue,
          updated_at: now,
        });
      } else {
        await db.insert(
          "cloudReviewSettings",
          {
            _id: docId,
            _creationTime: now,
            project_id: cleanProjectId,
            default_reviewer_json: jsonValue,
            updated_at: now,
          },
          { allowExplicitId: true },
        );
      }
    });
    return this.getDefaultReviewerSync(cleanProjectId);
  }

  listSync(
    orgId: string,
    options?: {
      readonly threadId?: string | undefined;
      readonly repo?: string | undefined;
      readonly branch?: string | undefined;
      readonly projectId?: string | undefined;
      readonly workstreamId?: string | undefined;
      readonly state?: CloudReviewState | undefined;
      readonly sinceRevision?: number | undefined;
      readonly limit?: number | undefined;
      readonly filter?: ((review: CloudReview) => boolean) | undefined;
    },
  ): ReadonlyArray<CloudReview> {
    const limit = Math.max(
      1,
      Math.min(MAX_LIST_LIMIT, Math.trunc(options?.limit ?? DEFAULT_LIST_LIMIT)),
    );
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (options?.projectId) {
      clauses.push("json_extract(__doc__, '$.project_id') = ?");
      params.push(options.projectId);
    }
    if (options?.workstreamId) {
      clauses.push("json_extract(__doc__, '$.workstream_id') = ?");
      params.push(options.workstreamId);
    }
    if (options?.state) {
      clauses.push("json_extract(__doc__, '$.state') = ?");
      params.push(options.state);
    }
    if (options?.sinceRevision !== undefined && Number.isFinite(options.sinceRevision)) {
      clauses.push("COALESCE(json_extract(__doc__, '$._commitSeq'), 0) > ?");
      params.push(Math.floor(options.sinceRevision));
    }

    const filterThread = options?.threadId?.trim() || undefined;
    const filterRepo = options?.repo?.trim() || undefined;
    const filterBranch = options?.branch?.trim() || undefined;
    const normRepo = filterRepo ? normalizeReviewRepo(filterRepo) : null;
    const repoTail = normRepo ? normRepo.split("/").slice(-2).join("/") : null;

    if (filterThread) {
      const threadClauses = [
        "json_extract(__doc__, '$.requested_thread_id') = ?",
        "json_extract(__doc__, '$.implementer_thread_id') = ?",
        "instr(COALESCE(json_extract(__doc__, '$.reviewers_json'), ''), ?) > 0",
      ];
      params.push(filterThread, filterThread, `"t3codeThreadId":"${filterThread}"`);
      if (filterBranch && normRepo && repoTail) {
        threadClauses.push(
          "(json_extract(__doc__, '$.branch') = ? AND (json_extract(__doc__, '$.repo') = ? OR json_extract(__doc__, '$.repo') = ? OR json_extract(__doc__, '$.repo') LIKE ?))",
        );
        params.push(filterBranch, normRepo, repoTail, `%/${repoTail}`);
      }
      clauses.push(`(${threadClauses.join(" OR ")})`);
    } else {
      if (filterBranch) {
        clauses.push("json_extract(__doc__, '$.branch') = ?");
        params.push(filterBranch);
      }
      if (normRepo && repoTail) {
        clauses.push(
          "(json_extract(__doc__, '$.repo') = ? OR json_extract(__doc__, '$.repo') = ? OR json_extract(__doc__, '$.repo') LIKE ?)",
        );
        params.push(normRepo, repoTail, `%/${repoTail}`);
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    // Fetch a bounded window; expand slightly when an external viewer filter is present.
    const sqlLimit = options?.filter ? Math.min(MAX_LIST_LIMIT * 3, limit * 3) : limit;
    const rows = this.sql
      .exec<StoredCloudReviewRow>(
        reviewSummarySelectSql(
          `${where} ORDER BY json_extract(__doc__, '$.requested_at') DESC, json_extract(__doc__, '$.number') DESC LIMIT ?`,
        ),
        ...params,
        sqlLimit,
      )
      .toArray();

    const results: CloudReview[] = [];
    for (const row of rows) {
      const review = this.toSummary(orgId, row);
      if (filterThread) {
        const matchesThread =
          review.requestedThreadId === filterThread ||
          review.implementerThreadId === filterThread ||
          review.reviewers.some((r) => r.t3codeThreadId === filterThread);
        const matchesRepoBranch =
          Boolean(filterRepo && filterBranch) &&
          repoMatches(review.repo, filterRepo!) &&
          review.branch?.trim() === filterBranch;
        if (!matchesThread && !matchesRepoBranch) continue;
      } else {
        if (filterRepo && !repoMatches(review.repo, filterRepo)) continue;
        if (filterBranch && review.branch?.trim() !== filterBranch) continue;
      }
      if (options?.filter && !options.filter(review)) continue;
      results.push(review);
      if (results.length >= limit) break;
    }
    return results;
  }

  getDetailSync(orgId: string, idOrNumber: string | number): CloudReviewDetail | null {
    const row = this.getRowSync(idOrNumber);
    return row ? this.toDetail(orgId, row) : null;
  }

  async request(
    orgId: string,
    input: CloudReviewRequestInput,
    actor: CloudReviewActor,
  ): Promise<CloudReviewDetail> {
    const title = cleanStr(input.title, MAX_TITLE_CHARS);
    if (!title) throw new Error("Review title is required.");
    const projectId = cleanStr(input.projectId, 128);
    if (!projectId) {
      throw new Error("Reviews must belong to a project (projectId is required).");
    }
    const now = Date.now();
    const id = `rev_${randomToken(12)}`;
    const number = this.nextReviewNumberSync();
    const repo = normalizeReviewRepo(input.repo);
    const branch = cleanStr(input.branch, 240) ?? null;
    const base = cleanStr(input.base, 80) ?? null;
    const head = cleanStr(input.head, 80) ?? null;
    const snapshotOf = cleanStr(input.snapshotOf, 80) ?? null;
    const instructions = cleanStr(input.instructions, MAX_INSTRUCTIONS_CHARS) ?? null;
    const guidance = cleanUserGuidance(input.userGuidance, input.userGuidanceTruncated);
    const implementerModel = cleanStr(input.implementerModel ?? actor.model, 160) ?? null;
    const requestedThreadId = cleanStr(input.requestedThreadId ?? actor.threadId, 256) ?? null;
    const implementerThreadId =
      cleanStr(input.implementerThreadId ?? requestedThreadId, 256) ?? null;
    const environmentId = cleanStr(input.environmentId, 256) ?? null;
    const workstreamId = cleanStr(input.workstreamId, 256) ?? null;
    const events = appendEvent([], "requested", `Requested review ${id}: ${title}`, actor, now);

    await this.shard.write(async (db) => {
      await db.insert(
        "cloudReviews",
        {
          _id: id,
          _creationTime: now,
          number,
          project_id: projectId,
          repo,
          branch,
          base,
          head,
          snapshot_of: snapshotOf,
          title,
          instructions,
          ...(guidance.text !== null
            ? {
                user_guidance: guidance.text,
                user_guidance_truncated: guidance.truncated,
              }
            : {}),
          summary: null,
          state: "requested",
          model: null,
          implementer_model: implementerModel,
          requested_thread_id: requestedThreadId,
          implementer_thread_id: implementerThreadId,
          environment_id: environmentId,
          workstream_id: workstreamId,
          requested_by_user_id: cleanStr(actor.userId, 128) ?? null,
          requested_by_display_name: cleanStr(actor.displayName, 128) ?? null,
          requested_by_avatar_url: cleanStr(actor.avatarUrl, 2048) ?? null,
          walkthrough_steps: null,
          reviewers_json: "[]",
          findings_json: "[]",
          responses_json: "[]",
          events_json: JSON.stringify(events),
          requested_at: now,
          updated_at: now,
          closed_at: null,
        },
        { allowExplicitId: true },
      );
    });

    return this.getDetailSync(orgId, id)!;
  }

  async startReviewer(
    orgId: string,
    idOrNumber: string | number,
    input: {
      readonly model?: string | undefined;
      readonly subagent?: string | undefined;
      readonly t3codeThreadId?: string | undefined;
    },
    actor: CloudReviewActor,
  ): Promise<{
    readonly review: CloudReviewDetail;
    readonly reviewer: CloudReviewReviewer;
  } | null> {
    const row = this.getRowSync(idOrNumber);
    if (!row) return null;
    if (row.state === "cancelled") {
      throw new Error("Cannot start a review that has been cancelled.");
    }
    const now = Date.now();
    const reviewers = parseJsonArray<CloudReviewReviewer>(row.reviewers_json);
    const events = parseJsonArray<CloudReviewEvent>(row.events_json);
    const model = cleanStr(input.model ?? actor.model, 160);
    const subagent = cleanStr(input.subagent, 120);
    const t3codeThreadId = cleanStr(input.t3codeThreadId ?? actor.threadId, 256);

    // Re-use an already active reviewer matching the same threadId + subagent + model if called twice.
    const existingActive = reviewers.find(
      (r) =>
        r.state === "in_progress" &&
        (t3codeThreadId ? r.t3codeThreadId === t3codeThreadId : false) &&
        (subagent ?? "") === (r.subagent ?? "") &&
        (!model || !r.model || r.model === model),
    );
    if (existingActive) {
      return { review: this.toDetail(orgId, row), reviewer: existingActive };
    }

    const nextId = reviewers.length > 0 ? Math.max(...reviewers.map((r) => r.id)) + 1 : 1;
    const reviewer: CloudReviewReviewer = {
      id: nextId,
      state: "in_progress",
      findingsCount: 0,
      startedAt: now,
      actorKind: actor.kind,
      ...(model ? { model } : {}),
      ...(subagent ? { subagent } : {}),
      ...(t3codeThreadId ? { t3codeThreadId } : {}),
    };
    const nextReviewers = [...reviewers, reviewer];
    const nextState: CloudReviewState = row.state === "closed" ? "in_progress" : "in_progress";
    const nextEvents = appendEvent(
      events,
      "reviewer_started",
      `Reviewer ${nextId}${model ? ` (${model})` : ""} started`,
      { ...actor, ...(model ? { model } : {}) },
      now,
    );

    await this.shard.write(async (db) => {
      await db.patch("cloudReviews", row.id, {
        state: nextState,
        model: model ?? row.model,
        closed_at: nextState === "in_progress" ? null : row.closed_at,
        reviewers_json: JSON.stringify(nextReviewers),
        events_json: JSON.stringify(nextEvents),
        updated_at: now,
      });
    });

    return { review: this.getDetailSync(orgId, row.id)!, reviewer };
  }

  private resolveReviewerIndex(
    reviewers: ReadonlyArray<CloudReviewReviewer>,
    selector: {
      readonly reviewerId?: number | undefined;
      readonly model?: string | undefined;
      readonly subagent?: string | undefined;
      readonly threadId?: string | null | undefined;
    },
  ): number {
    if (selector.reviewerId !== undefined) {
      return reviewers.findIndex((r) => r.id === selector.reviewerId);
    }
    const threadId = cleanStr(selector.threadId, 256);
    const subagent = cleanStr(selector.subagent, 120);
    const model = cleanStr(selector.model, 160);
    const matchesSelector = (r: CloudReviewReviewer): boolean => {
      if (subagent && r.subagent !== subagent) return false;
      if (model && r.model !== model) return false;
      if (threadId && r.t3codeThreadId !== threadId) return false;
      return Boolean(subagent || model || threadId);
    };
    // Prefer an active reviewer matching every supplied selector, searching newest first.
    for (let i = reviewers.length - 1; i >= 0; i -= 1) {
      const r = reviewers[i]!;
      if (r.state === "in_progress" && matchesSelector(r)) return i;
    }
    for (let i = reviewers.length - 1; i >= 0; i -= 1) {
      const r = reviewers[i]!;
      if (matchesSelector(r)) return i;
    }
    if (!subagent && !model && !threadId && reviewers.length === 1) {
      return 0;
    }
    return -1;
  }

  async reportFindings(
    orgId: string,
    idOrNumber: string | number,
    input: {
      readonly reviewerId?: number | undefined;
      readonly model?: string | undefined;
      readonly subagent?: string | undefined;
      readonly findings: ReadonlyArray<CloudReviewFindingInput>;
    },
    actor: CloudReviewActor,
  ): Promise<{
    readonly review: CloudReviewDetail;
    readonly addedFindings: ReadonlyArray<CloudReviewFinding>;
  } | null> {
    const row = this.getRowSync(idOrNumber);
    if (!row) return null;
    if (row.state === "cancelled") {
      throw new Error("Cannot finish a reviewer on a cancelled review.");
    }
    const now = Date.now();
    const reviewers = parseJsonArray<CloudReviewReviewer>(row.reviewers_json);
    const findings = parseJsonArray<CloudReviewFinding>(row.findings_json);
    const events = parseJsonArray<CloudReviewEvent>(row.events_json);

    let reviewerIdx = this.resolveReviewerIndex(reviewers, {
      reviewerId: input.reviewerId,
      model: input.model ?? actor.model ?? undefined,
      subagent: input.subagent,
      threadId: actor.threadId,
    });
    const nextReviewers = [...reviewers];
    if (reviewerIdx < 0) {
      // Auto-register reviewer if caller reports findings without calling start first.
      const nextReviewerId =
        nextReviewers.length > 0 ? Math.max(...nextReviewers.map((r) => r.id)) + 1 : 1;
      const model = cleanStr(input.model ?? actor.model, 160);
      const subagent = cleanStr(input.subagent, 120);
      const threadId = cleanStr(actor.threadId, 256);
      nextReviewers.push({
        id: nextReviewerId,
        state: "in_progress",
        findingsCount: 0,
        startedAt: now,
        actorKind: actor.kind,
        ...(model ? { model } : {}),
        ...(subagent ? { subagent } : {}),
        ...(threadId ? { t3codeThreadId: threadId } : {}),
      });
      reviewerIdx = nextReviewers.length - 1;
    }

    const reviewer = nextReviewers[reviewerIdx]!;
    let nextFindingId = findings.length > 0 ? Math.max(...findings.map((f) => f.id)) + 1 : 1;
    const added: CloudReviewFinding[] = [];
    for (const raw of input.findings) {
      const title =
        cleanStr(raw.title ?? raw.short_summary, MAX_FINDING_TITLE_CHARS) ??
        `Finding ${nextFindingId}`;
      const summary = cleanStr(raw.summary, MAX_FINDING_SUMMARY_CHARS);
      const failureScenario = cleanStr(
        raw.failureScenario ?? raw.failure_scenario,
        MAX_FINDING_SUMMARY_CHARS,
      );
      const kind = normalizeFindingKind(raw.kind);
      const category = cleanStr(raw.category, 64);
      const severity = normalizeSeverity(raw.severity, kind);
      const verdict = normalizeVerdict(raw.verdict);
      const locations: CloudReviewLocation[] = [];
      if (raw.locations && raw.locations.length > 0) {
        for (const loc of raw.locations) {
          const path = cleanStr(loc.path, 512);
          if (!path) continue;
          const startLineRaw = loc.startLine ?? loc.start_line;
          const endLineRaw = loc.endLine ?? loc.end_line;
          const startLine =
            typeof startLineRaw === "number" && Number.isFinite(startLineRaw) && startLineRaw > 0
              ? Math.trunc(startLineRaw)
              : undefined;
          const endLine =
            typeof endLineRaw === "number" && Number.isFinite(endLineRaw) && endLineRaw > 0
              ? Math.trunc(endLineRaw)
              : undefined;
          const excerpt = cleanStr(loc.excerpt, MAX_EXCERPT_CHARS);
          locations.push({
            path,
            ...(startLine !== undefined ? { startLine } : {}),
            ...(endLine !== undefined ? { endLine } : {}),
            ...(excerpt !== undefined ? { excerpt } : {}),
          });
        }
      } else if (raw.file) {
        const path = cleanStr(raw.file, 512);
        if (path) {
          const startLine =
            typeof raw.line === "number" && Number.isFinite(raw.line) && raw.line > 0
              ? Math.trunc(raw.line)
              : undefined;
          locations.push({
            path,
            ...(startLine !== undefined ? { startLine } : {}),
          });
        }
      }
      added.push({
        id: nextFindingId,
        ...(kind !== "code" ? { kind } : {}),
        title,
        severity,
        decision: "open",
        reviewerId: reviewer.id,
        locations,
        ...(summary !== undefined ? { summary } : {}),
        ...(failureScenario !== undefined ? { failureScenario } : {}),
        ...(category !== undefined ? { category } : {}),
        ...(verdict !== undefined ? { verdict } : {}),
      });
      nextFindingId += 1;
    }

    nextReviewers[reviewerIdx] = {
      ...reviewer,
      findingsCount: reviewer.findingsCount + added.length,
    };
    const nextFindings = [...findings, ...added];
    const nextEvents = appendEvent(
      events,
      "findings_reported",
      added.length === 0
        ? `Reviewer #${reviewer.id} reported no findings`
        : `Reviewer #${reviewer.id} reported ${added.length} finding${added.length === 1 ? "" : "s"}`,
      { ...actor, ...(reviewer.model ? { model: reviewer.model } : {}) },
      now,
    );

    await this.shard.write(async (db) => {
      await db.patch("cloudReviews", row.id, {
        state: row.state === "requested" || row.state === "closed" ? "in_progress" : row.state,
        closed_at: row.state === "closed" ? null : row.closed_at,
        model: reviewer.model ?? row.model,
        reviewers_json: JSON.stringify(nextReviewers),
        findings_json: JSON.stringify(nextFindings),
        events_json: JSON.stringify(nextEvents),
        updated_at: now,
      });
    });

    return { review: this.getDetailSync(orgId, row.id)!, addedFindings: added };
  }

  async finishReviewer(
    orgId: string,
    idOrNumber: string | number,
    input: {
      readonly reviewerId?: number | undefined;
      readonly model?: string | undefined;
      readonly subagent?: string | undefined;
      readonly status?: "done" | "failed" | undefined;
      readonly summary?: string | undefined;
      readonly reason?: string | undefined;
      readonly reportMarkdown?: string | undefined;
    },
    actor: CloudReviewActor,
  ): Promise<{
    readonly review: CloudReviewDetail;
    readonly autoClosed: boolean;
    readonly deferredToFile: ReadonlyArray<CloudReviewFinding>;
  } | null> {
    const row = this.getRowSync(idOrNumber);
    if (!row) return null;
    if (row.state === "cancelled") {
      throw new Error("Cannot finish a reviewer on a cancelled review.");
    }
    const now = Date.now();
    const reviewers = parseJsonArray<CloudReviewReviewer>(row.reviewers_json);
    const findings = parseJsonArray<CloudReviewFinding>(row.findings_json);
    let events = parseJsonArray<CloudReviewEvent>(row.events_json);
    const status = input.status === "failed" ? "failed" : "done";
    const summaryText = cleanStr(input.summary ?? input.reason, MAX_SUMMARY_CHARS);
    const reportMarkdown = cleanStr(input.reportMarkdown, MAX_REPORT_MARKDOWN_CHARS);

    let reviewerIdx = this.resolveReviewerIndex(reviewers, {
      reviewerId: input.reviewerId,
      model: input.model ?? actor.model ?? undefined,
      subagent: input.subagent,
      threadId: actor.threadId,
    });
    const nextReviewers = [...reviewers];
    if (reviewerIdx < 0) {
      const nextReviewerId =
        nextReviewers.length > 0 ? Math.max(...nextReviewers.map((r) => r.id)) + 1 : 1;
      const model = cleanStr(input.model ?? actor.model, 160);
      const subagent = cleanStr(input.subagent, 120);
      const threadId = cleanStr(actor.threadId, 256);
      nextReviewers.push({
        id: nextReviewerId,
        state: status,
        findingsCount: 0,
        startedAt: now,
        endedAt: now,
        actorKind: actor.kind,
        ...(model ? { model } : {}),
        ...(subagent ? { subagent } : {}),
        ...(threadId ? { t3codeThreadId: threadId } : {}),
        ...(summaryText ? { summary: summaryText } : {}),
        ...(reportMarkdown ? { reportMarkdown } : {}),
      });
      reviewerIdx = nextReviewers.length - 1;
    } else {
      const existing = nextReviewers[reviewerIdx]!;
      nextReviewers[reviewerIdx] = {
        ...existing,
        state: status,
        endedAt: now,
        ...(summaryText !== undefined ? { summary: summaryText } : {}),
        ...(reportMarkdown !== undefined ? { reportMarkdown } : {}),
      };
    }

    const finishedReviewer = nextReviewers[reviewerIdx]!;
    events = appendEvent(
      events,
      status === "failed" ? "reviewer_failed" : "reviewer_finished",
      status === "failed"
        ? `Reviewer #${finishedReviewer.id} failed${summaryText ? `: ${summaryText}` : ""}`
        : `Reviewer #${finishedReviewer.id} finished${summaryText ? `: ${summaryText}` : ""}`,
      { ...actor, ...(finishedReviewer.model ? { model: finishedReviewer.model } : {}) },
      now,
    );

    const currentState = normalizeState(row.state);
    const anyActive = nextReviewers.some((r) => r.state === "in_progress");
    const anyDone = nextReviewers.some((r) => r.state === "done");
    let nextState: CloudReviewState =
      currentState === "closed"
        ? "closed"
        : anyActive
          ? "in_progress"
          : anyDone
            ? "done"
            : "failed";
    let closedAt: number | null = row.closed_at;
    let autoClosed = false;
    if (currentState !== "closed" && shouldAutoClose(nextState, nextReviewers, findings)) {
      nextState = "closed";
      closedAt = now;
      autoClosed = true;
      events = appendEvent(
        events,
        "closed",
        findings.length === 0
          ? "Review auto-closed with no findings"
          : "Review auto-closed with all findings triaged",
        actor,
        now,
      );
    }

    const deferredToFile = autoClosed
      ? findings.filter((f) => f.decision === "deferred" && !f.workstreamTaskId)
      : [];

    await this.shard.write(async (db) => {
      await db.patch("cloudReviews", row.id, {
        state: nextState,
        summary: summaryText ?? row.summary,
        model: finishedReviewer.model ?? row.model,
        closed_at: closedAt,
        reviewers_json: JSON.stringify(nextReviewers),
        events_json: JSON.stringify(events),
        updated_at: now,
      });
    });

    return { review: this.getDetailSync(orgId, row.id)!, autoClosed, deferredToFile };
  }

  async triageFindings(
    orgId: string,
    idOrNumber: string | number,
    mutation: CloudReviewTriageMutation,
    actor: CloudReviewActor,
  ): Promise<{
    readonly review: CloudReviewDetail;
    readonly autoClosed: boolean;
    readonly deferredToFile: ReadonlyArray<CloudReviewFinding>;
    readonly updatedFindings: ReadonlyArray<CloudReviewFinding>;
  } | null> {
    const row = this.getRowSync(idOrNumber);
    if (!row) return null;
    if (mutation.findingIds.length === 0) {
      throw new Error("At least one findingId is required.");
    }
    if (!mutation.decision && !mutation.quickAction) {
      throw new Error("Either decision or quickAction is required.");
    }
    const now = Date.now();
    const reviewers = parseJsonArray<CloudReviewReviewer>(row.reviewers_json);
    const findings = parseJsonArray<CloudReviewFinding>(row.findings_json);
    let events = parseJsonArray<CloudReviewEvent>(row.events_json);
    const targetIds = new Set(mutation.findingIds);
    const updatedFindings: CloudReviewFinding[] = [];
    const reason = cleanStr(mutation.reason, MAX_REASON_CHARS);
    const fixedCommit = cleanStr(mutation.commit, 80);
    const fixedWhere = cleanStr(mutation.where, 240);
    const fixedNotes = cleanStr(mutation.notes, MAX_REASON_CHARS);
    const invalidEvidence = cleanStr(mutation.evidence, MAX_FINDING_SUMMARY_CHARS);
    const actorModel = cleanStr(actor.model, 160);
    const actorUserId = cleanStr(actor.userId, 128);
    const actorDisplayName = cleanStr(actor.displayName, 128);

    const nextFindings = findings.map((finding) => {
      if (!targetIds.has(finding.id)) return finding;
      const effectiveDecision: CloudFindingDecision =
        mutation.decision ?? (mutation.quickAction === "wont_fix" ? "wont_fix" : finding.decision);
      const next: CloudReviewFinding = {
        ...finding,
        decision: effectiveDecision,
        ...(reason !== undefined
          ? { decisionReason: reason }
          : effectiveDecision === "open"
            ? {}
            : finding.decisionReason !== undefined
              ? { decisionReason: finding.decisionReason }
              : {}),
        decisionActorKind: actor.kind,
        ...(actorModel !== undefined ? { decisionActorModel: actorModel } : {}),
        ...(actorUserId !== undefined ? { decisionActorUserId: actorUserId } : {}),
        ...(actorDisplayName !== undefined ? { decisionActorDisplayName: actorDisplayName } : {}),
        decidedAt: now,
        ...(fixedCommit !== undefined ? { fixedCommit } : {}),
        ...(fixedWhere !== undefined ? { fixedWhere } : {}),
        ...(fixedNotes !== undefined ? { fixedNotes } : {}),
        ...(invalidEvidence !== undefined ? { invalidEvidence } : {}),
        ...(mutation.quickAction !== undefined
          ? { quickAction: mutation.quickAction, quickBy: actor.kind, quickAt: now }
          : {}),
      };
      if (effectiveDecision === "open") {
        // Clear stale resolution fields on reopen.
        const {
          decisionReason: _r,
          fixedCommit: _fc,
          fixedWhere: _fw,
          fixedNotes: _fn,
          invalidEvidence: _ie,
          quickAction: _qa,
          quickBy: _qb,
          quickAt: _qt,
          ...reopened
        } = next;
        const reopenedFinding: CloudReviewFinding = {
          ...reopened,
          ...(mutation.quickAction !== undefined
            ? { quickAction: mutation.quickAction, quickBy: actor.kind, quickAt: now }
            : {}),
        };
        updatedFindings.push(reopenedFinding);
        return reopenedFinding;
      }
      updatedFindings.push(next);
      return next;
    });

    if (updatedFindings.length === 0) {
      throw new Error("None of the specified finding IDs exist on this review.");
    }

    const label = mutation.quickAction
      ? `quick:${mutation.quickAction}`
      : (mutation.decision ?? "updated");
    const idsText = updatedFindings.map((f) => `#${f.id}`).join(", ");
    events = appendEvent(
      events,
      "finding_decided",
      `Marked finding ${idsText} as ${label}${reason ? ` (${reason})` : ""}`,
      actor,
      now,
    );

    let nextState = normalizeState(row.state);
    let closedAt = row.closed_at;
    let autoClosed = false;
    if (updatedFindings.some((f) => f.decision === "open") && nextState === "closed") {
      nextState = "done";
      closedAt = null;
    } else if (shouldAutoClose(nextState, reviewers, nextFindings)) {
      nextState = "closed";
      closedAt = now;
      autoClosed = true;
      events = appendEvent(
        events,
        "closed",
        "Review auto-closed with all findings triaged",
        actor,
        now,
      );
    }

    const deferredToFile = autoClosed
      ? nextFindings.filter((f) => f.decision === "deferred" && !f.workstreamTaskId)
      : [];

    await this.shard.write(async (db) => {
      await db.patch("cloudReviews", row.id, {
        state: nextState,
        closed_at: closedAt,
        findings_json: JSON.stringify(nextFindings),
        events_json: JSON.stringify(events),
        updated_at: now,
      });
    });

    return {
      review: this.getDetailSync(orgId, row.id)!,
      autoClosed,
      deferredToFile,
      updatedFindings,
    };
  }

  async attachWorkstreamTasks(
    orgId: string,
    reviewId: string,
    taskIdByFindingId: ReadonlyMap<number, string>,
  ): Promise<CloudReviewDetail | null> {
    if (taskIdByFindingId.size === 0) return this.getDetailSync(orgId, reviewId);
    const row = this.getRowSync(reviewId);
    if (!row) return null;
    const findings = parseJsonArray<CloudReviewFinding>(row.findings_json);
    const nextFindings = findings.map((finding) => {
      const taskId = taskIdByFindingId.get(finding.id);
      return taskId ? { ...finding, workstreamTaskId: taskId } : finding;
    });
    await this.shard.write(async (db) => {
      await db.patch("cloudReviews", row.id, {
        findings_json: JSON.stringify(nextFindings),
        updated_at: Date.now(),
      });
    });
    return this.getDetailSync(orgId, row.id);
  }

  async lifecycle(
    orgId: string,
    idOrNumber: string | number,
    action: "close" | "reopen" | "cancel",
    reason: string | undefined,
    actor: CloudReviewActor,
  ): Promise<{
    readonly review: CloudReviewDetail;
    readonly deferredToFile: ReadonlyArray<CloudReviewFinding>;
  } | null> {
    const row = this.getRowSync(idOrNumber);
    if (!row) return null;
    const currentState = normalizeState(row.state);
    const findings = parseJsonArray<CloudReviewFinding>(row.findings_json);
    const reviewers = parseJsonArray<CloudReviewReviewer>(row.reviewers_json);
    const cleanReason = cleanStr(reason, MAX_REASON_CHARS);

    if (action === "close" && currentState === "closed") {
      return {
        review: this.toDetail(orgId, row),
        deferredToFile: findings.filter((f) => f.decision === "deferred" && !f.workstreamTaskId),
      };
    }

    const now = Date.now();
    let nextState: CloudReviewState;
    let closedAt: number | null = row.closed_at;
    let eventType: string;
    let eventSummary: string;

    if (action === "close") {
      nextState = "closed";
      closedAt = now;
      eventType = "closed";
      eventSummary = cleanReason ? `Closed review: ${cleanReason}` : "Closed review";
    } else if (action === "cancel") {
      nextState = "cancelled";
      closedAt = now;
      eventType = "cancelled";
      eventSummary = cleanReason ? `Cancelled review: ${cleanReason}` : "Cancelled review";
    } else {
      nextState = reviewers.some((r) => r.state === "in_progress")
        ? "in_progress"
        : reviewers.length > 0
          ? "done"
          : "requested";
      closedAt = null;
      eventType = "reopened";
      eventSummary = cleanReason ? `Reopened review: ${cleanReason}` : "Reopened review";
    }

    const events = appendEvent(
      parseJsonArray<CloudReviewEvent>(row.events_json),
      eventType,
      eventSummary,
      actor,
      now,
    );

    await this.shard.write(async (db) => {
      await db.patch("cloudReviews", row.id, {
        state: nextState,
        closed_at: closedAt,
        events_json: JSON.stringify(events),
        updated_at: now,
      });
    });

    const deferredToFile =
      action === "close"
        ? findings.filter((f) => f.decision === "deferred" && !f.workstreamTaskId)
        : [];
    return { review: this.getDetailSync(orgId, row.id)!, deferredToFile };
  }

  async addResponse(
    orgId: string,
    idOrNumber: string | number,
    input: {
      readonly body: string;
      readonly findingId?: number | undefined;
      readonly stepIndex?: number | undefined;
      readonly hunkId?: string | undefined;
      readonly path?: string | undefined;
      readonly line?: number | undefined;
      readonly verdict?: CloudReviewSubmissionVerdict | undefined;
    },
    actor: CloudReviewActor,
  ): Promise<{
    readonly review: CloudReviewDetail;
    readonly response: CloudReviewResponse;
  } | null> {
    const row = this.getRowSync(idOrNumber);
    if (!row) return null;
    const body = cleanStr(input.body, MAX_RESPONSE_BODY_CHARS);
    if (!body) throw new Error("Response body is required.");
    const now = Date.now();
    const responses = parseJsonArray<CloudReviewResponse>(row.responses_json);
    const nextId = responses.length > 0 ? responses[responses.length - 1]!.id + 1 : 1;
    const actorUserId = cleanStr(actor.userId, 128);
    const actorDisplayName = cleanStr(actor.displayName, 128);
    const actorModel = cleanStr(actor.model, 160);
    const actorThreadId = cleanStr(actor.threadId, 256);
    const hunkId = cleanStr(input.hunkId, 64);
    const path = cleanStr(input.path, 512);
    const line =
      typeof input.line === "number" && Number.isFinite(input.line) && input.line > 0
        ? Math.trunc(input.line)
        : undefined;
    const findingId =
      typeof input.findingId === "number" && Number.isFinite(input.findingId) && input.findingId > 0
        ? Math.trunc(input.findingId)
        : undefined;
    const stepIndex =
      typeof input.stepIndex === "number" && Number.isFinite(input.stepIndex) && input.stepIndex > 0
        ? Math.trunc(input.stepIndex)
        : undefined;

    const response: CloudReviewResponse = {
      id: nextId,
      body,
      actorKind: actor.kind,
      createdAt: now,
      ...(findingId !== undefined ? { findingId } : {}),
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      ...(hunkId !== undefined ? { hunkId } : {}),
      ...(path !== undefined ? { path } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(input.verdict !== undefined ? { verdict: input.verdict } : {}),
      ...(actorUserId !== undefined ? { actorUserId } : {}),
      ...(actorDisplayName !== undefined ? { actorDisplayName } : {}),
      ...(actorModel !== undefined ? { actorModel } : {}),
      ...(actorThreadId !== undefined ? { actorThreadId } : {}),
      ...(actor.kind === "agent" ? { readByAgentAt: now } : {}),
    };

    const nextResponses = [...responses, response];
    const targetLabel = findingId
      ? ` on finding F${findingId}`
      : path
        ? ` on ${path}${line ? `:${line}` : ""}`
        : stepIndex
          ? ` on step ${stepIndex}`
          : "";
    const events = appendEvent(
      parseJsonArray<CloudReviewEvent>(row.events_json),
      "response_added",
      `Commented${targetLabel}`,
      actor,
      now,
    );

    await this.shard.write(async (db) => {
      await db.patch("cloudReviews", row.id, {
        responses_json: JSON.stringify(nextResponses),
        events_json: JSON.stringify(events),
        updated_at: now,
      });
    });

    return { review: this.getDetailSync(orgId, row.id)!, response };
  }

  async submitReview(
    orgId: string,
    idOrNumber: string | number,
    input: {
      readonly verdict: CloudReviewSubmissionVerdict;
      readonly comment?: string | undefined;
      readonly comments?: ReadonlyArray<CloudReviewBatchCommentInput> | undefined;
    },
    actor: CloudReviewActor,
  ): Promise<{
    readonly review: CloudReviewDetail;
    readonly addedResponses: ReadonlyArray<CloudReviewResponse>;
  } | null> {
    const row = this.getRowSync(idOrNumber);
    if (!row) return null;
    if (row.state === "cancelled") {
      throw new Error("Cannot finish a reviewer on a cancelled review.");
    }
    const now = Date.now();
    const responses = parseJsonArray<CloudReviewResponse>(row.responses_json);
    let nextId = responses.length > 0 ? responses[responses.length - 1]!.id + 1 : 1;
    const actorUserId = cleanStr(actor.userId, 128);
    const actorDisplayName = cleanStr(actor.displayName, 128);
    const actorModel = cleanStr(actor.model, 160);
    const actorThreadId = cleanStr(actor.threadId, 256);

    const added: CloudReviewResponse[] = [];
    for (const item of input.comments ?? []) {
      const body = cleanStr(item.body, MAX_RESPONSE_BODY_CHARS);
      if (!body) continue;
      added.push({
        id: nextId,
        body,
        actorKind: actor.kind,
        createdAt: now,
        ...(item.findingId !== undefined ? { findingId: Math.trunc(item.findingId) } : {}),
        ...(item.stepIndex !== undefined ? { stepIndex: Math.trunc(item.stepIndex) } : {}),
        ...(cleanStr(item.hunkId, 64) ? { hunkId: cleanStr(item.hunkId, 64)! } : {}),
        ...(cleanStr(item.path, 512) ? { path: cleanStr(item.path, 512)! } : {}),
        ...(item.line !== undefined && item.line > 0 ? { line: Math.trunc(item.line) } : {}),
        ...(actorUserId !== undefined ? { actorUserId } : {}),
        ...(actorDisplayName !== undefined ? { actorDisplayName } : {}),
        ...(actorModel !== undefined ? { actorModel } : {}),
        ...(actorThreadId !== undefined ? { actorThreadId } : {}),
        ...(actor.kind === "agent" ? { readByAgentAt: now } : {}),
      });
      nextId += 1;
    }

    const overallBody =
      cleanStr(input.comment, MAX_RESPONSE_BODY_CHARS) ??
      (input.verdict === "approve"
        ? "Approved review."
        : input.verdict === "request_changes"
          ? "Requested changes."
          : "Submitted review comments.");
    added.push({
      id: nextId,
      body: overallBody,
      verdict: input.verdict,
      actorKind: actor.kind,
      createdAt: now,
      ...(actorUserId !== undefined ? { actorUserId } : {}),
      ...(actorDisplayName !== undefined ? { actorDisplayName } : {}),
      ...(actorModel !== undefined ? { actorModel } : {}),
      ...(actorThreadId !== undefined ? { actorThreadId } : {}),
      ...(actor.kind === "agent" ? { readByAgentAt: now } : {}),
    });

    const nextResponses = [...responses, ...added];
    const events = appendEvent(
      parseJsonArray<CloudReviewEvent>(row.events_json),
      "review_submitted",
      `Submitted review (${input.verdict})${added.length > 1 ? ` with ${added.length - 1} inline comments` : ""}`,
      actor,
      now,
    );

    await this.shard.write(async (db) => {
      await db.patch("cloudReviews", row.id, {
        responses_json: JSON.stringify(nextResponses),
        events_json: JSON.stringify(events),
        updated_at: now,
      });
    });

    return { review: this.getDetailSync(orgId, row.id)!, addedResponses: added };
  }

  async readResponses(
    orgId: string,
    idOrNumber: string | number,
    options?: {
      readonly unreadOnly?: boolean | undefined;
      readonly markRead?: boolean | undefined;
    },
  ): Promise<{
    readonly review: CloudReviewDetail;
    readonly responses: ReadonlyArray<CloudReviewResponse>;
  } | null> {
    const row = this.getRowSync(idOrNumber);
    if (!row) return null;
    const responses = parseJsonArray<CloudReviewResponse>(row.responses_json);
    const matching = options?.unreadOnly
      ? responses.filter((r) => r.actorKind === "user" && r.readByAgentAt === undefined)
      : responses;
    if (options?.markRead && matching.some((r) => r.readByAgentAt === undefined)) {
      const now = Date.now();
      const updated = responses.map((r) =>
        r.readByAgentAt === undefined ? { ...r, readByAgentAt: now } : r,
      );
      await this.shard.write(async (db) => {
        await db.patch("cloudReviews", row.id, {
          responses_json: JSON.stringify(updated),
          updated_at: now,
        });
      });
    }
    return { review: this.getDetailSync(orgId, row.id)!, responses: matching };
  }

  async setWalkthrough(
    orgId: string,
    idOrNumber: string | number,
    input: CloudReviewWalkthroughInput,
    actor: CloudReviewActor,
  ): Promise<CloudReviewDetail | null> {
    const row = this.getRowSync(idOrNumber);
    if (!row) return null;
    if (row.state === "cancelled") {
      throw new Error("Cannot finish a reviewer on a cancelled review.");
    }
    const now = Date.now();
    const steps: CloudReviewWalkthroughStep[] = input.steps.map((step, idx) => {
      const kind =
        step.kind === "supporting" || step.kind === "other" ? step.kind : ("core" as const);
      const narrative = cleanStr(step.narrative, MAX_FINDING_SUMMARY_CHARS);
      const hunks: CloudReviewWalkthroughHunk[] = (step.hunks ?? [])
        .filter((h): h is NonNullable<typeof h> => Boolean(h && typeof h === "object"))
        .map((h, hIdx) =>
          sanitizeWalkthroughHunk(h as Record<string, unknown>, `H${idx + 1}_${hIdx + 1}`),
        );
      return {
        index: idx + 1,
        title: cleanStr(step.title, MAX_TITLE_CHARS) ?? `Step ${idx + 1}`,
        kind,
        ...(narrative ? { narrative } : {}),
        hunks,
      };
    });

    const sanitizedOtherHunks = Array.isArray(input.otherHunks)
      ? input.otherHunks
          .filter((h): h is CloudReviewWalkthroughHunk => Boolean(h && typeof h === "object"))
          .map((h, idx) => sanitizeWalkthroughHunk(h as Record<string, unknown>, `O${idx + 1}`))
      : undefined;

    const overview = cleanStr(input.overview, MAX_SUMMARY_CHARS);
    const otherSummary = cleanStr(input.otherSummary ?? input.other_summary, MAX_SUMMARY_CHARS);
    const walkthrough: CloudReviewWalkthrough = {
      ...(overview ? { overview } : {}),
      ...(otherSummary ? { otherSummary } : {}),
      steps,
      ...(sanitizedOtherHunks && sanitizedOtherHunks.length > 0
        ? { otherHunks: sanitizedOtherHunks }
        : {}),
      updatedAt: now,
    };

    const existingWalkthrough = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM cloudReviewWalkthroughs WHERE json_extract(__doc__, '$.review_id') = ?",
        row.id,
      )
      .toArray()[0];

    const events = appendEvent(
      parseJsonArray<CloudReviewEvent>(row.events_json),
      "walkthrough_updated",
      `Attached walkthrough (${steps.length} step${steps.length === 1 ? "" : "s"})`,
      actor,
      now,
    );

    await this.shard.write(async (db) => {
      if (existingWalkthrough) {
        await db.patch("cloudReviewWalkthroughs", existingWalkthrough.id, {
          walkthrough_json: JSON.stringify(walkthrough),
          updated_at: now,
        });
      } else {
        await db.insert(
          "cloudReviewWalkthroughs",
          {
            _id: `rw_${randomToken(12)}`,
            _creationTime: now,
            review_id: row.id,
            walkthrough_json: JSON.stringify(walkthrough),
            updated_at: now,
          },
          { allowExplicitId: true },
        );
      }
      await db.patch("cloudReviews", row.id, {
        walkthrough_steps: steps.length,
        events_json: JSON.stringify(events),
        updated_at: now,
      });
    });

    return this.getDetailSync(orgId, row.id);
  }
}
