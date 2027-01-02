import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  PullRequestReviewGuide,
  PullRequestReviewGuideAgent,
  PullRequestReviewGuideAttention,
  PullRequestReviewGuideCreator,
  PullRequestReviewGuideExcerpt,
  PullRequestReviewGuideNote,
  PullRequestReviewGuideStop,
} from "@t3tools/contracts/pullRequestReviewGuide";
import type { WorkstreamShard } from "../workstreams/lunora.ts";

const MAX_GUIDE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_HOST_CHARS = 255;
const MAX_REPOSITORY_CHARS = 512;

const ATTENTION_KINDS = new Set<PullRequestReviewGuideAttention["kind"]>([
  "tradeoff",
  "contract",
  "product",
  "risk",
  "accessibility",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asTrimmedNonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asPositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function asSide(value: unknown): "new" | "old" | null {
  return value === "new" || value === "old" ? value : null;
}

function parseModelSelection(raw: unknown): ModelSelection | null {
  if (!isRecord(raw)) return null;
  const instanceId = asTrimmedNonEmpty(raw.instanceId);
  const model = asTrimmedNonEmpty(raw.model);
  if (!instanceId || !model) return null;
  let options: Array<{ readonly id: string; readonly value: string | boolean }> | undefined;
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options)) return null;
    options = [];
    for (const item of raw.options) {
      if (!isRecord(item)) return null;
      const id = asTrimmedNonEmpty(item.id);
      const value = item.value;
      if (!id || (typeof value !== "string" && typeof value !== "boolean")) return null;
      options.push({ id, value });
    }
  }
  return {
    instanceId: instanceId as ProviderInstanceId,
    model,
    ...(options !== undefined ? { options } : {}),
  };
}

function parseCreator(raw: unknown): PullRequestReviewGuideCreator | null {
  if (!isRecord(raw)) return null;
  const displayName = asTrimmedNonEmpty(raw.displayName);
  if (!displayName) return null;
  const userId = raw.userId === undefined ? undefined : asTrimmedNonEmpty(raw.userId);
  if (raw.userId !== undefined && !userId) return null;
  const login = raw.login === undefined ? undefined : asTrimmedNonEmpty(raw.login);
  if (raw.login !== undefined && !login) return null;
  if (raw.avatarUrl !== undefined && raw.avatarUrl !== null && typeof raw.avatarUrl !== "string") {
    return null;
  }
  return {
    ...(userId ? { userId } : {}),
    displayName,
    ...(login ? { login } : {}),
    ...(raw.avatarUrl !== undefined ? { avatarUrl: raw.avatarUrl as string | null } : {}),
  };
}

function parseAgent(raw: unknown): PullRequestReviewGuideAgent | null {
  if (!isRecord(raw)) return null;
  const model = asTrimmedNonEmpty(raw.model);
  if (!model) return null;
  const provider = raw.provider === undefined ? undefined : asTrimmedNonEmpty(raw.provider);
  if (raw.provider !== undefined && !provider) return null;
  const providerLabel =
    raw.providerLabel === undefined ? undefined : asTrimmedNonEmpty(raw.providerLabel);
  if (raw.providerLabel !== undefined && !providerLabel) return null;
  const modelLabel = raw.modelLabel === undefined ? undefined : asTrimmedNonEmpty(raw.modelLabel);
  if (raw.modelLabel !== undefined && !modelLabel) return null;
  let options: Record<string, string | number | boolean | null> | undefined;
  if (raw.options !== undefined) {
    if (!isRecord(raw.options)) return null;
    options = {};
    for (const [k, v] of Object.entries(raw.options)) {
      if (v !== null && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
        return null;
      }
      options[k] = v;
    }
  }
  return {
    ...(provider ? { provider } : {}),
    ...(providerLabel ? { providerLabel } : {}),
    model,
    ...(modelLabel ? { modelLabel } : {}),
    ...(options !== undefined ? { options } : {}),
  };
}

function parseStop(raw: unknown): PullRequestReviewGuideStop | null {
  if (!isRecord(raw)) return null;
  const title = asTrimmedNonEmpty(raw.title);
  if (!title || typeof raw.summary !== "string") return null;
  let attention: PullRequestReviewGuideAttention | null = null;
  if (raw.attention !== null) {
    if (!isRecord(raw.attention)) return null;
    const kind = raw.attention.kind;
    const note = asTrimmedNonEmpty(raw.attention.note);
    if (
      typeof kind !== "string" ||
      !ATTENTION_KINDS.has(kind as PullRequestReviewGuideAttention["kind"]) ||
      !note
    ) {
      return null;
    }
    attention = { kind: kind as PullRequestReviewGuideAttention["kind"], note };
  }
  if (!Array.isArray(raw.excerpts)) return null;
  const excerpts: Array<PullRequestReviewGuideExcerpt> = [];
  for (const item of raw.excerpts) {
    if (!isRecord(item)) return null;
    const side = asSide(item.side);
    const start = asPositiveInt(item.start);
    const end = asPositiveInt(item.end);
    if (
      typeof item.path !== "string" ||
      item.path.length === 0 ||
      !side ||
      start === null ||
      end === null ||
      typeof item.caption !== "string"
    ) {
      return null;
    }
    excerpts.push({ path: item.path, side, start, end, caption: item.caption });
  }
  if (!Array.isArray(raw.files)) return null;
  const files: Array<{ readonly path: string; readonly note?: string }> = [];
  for (const item of raw.files) {
    if (!isRecord(item) || typeof item.path !== "string" || item.path.length === 0) return null;
    if (item.note !== undefined && typeof item.note !== "string") return null;
    files.push(
      item.note !== undefined ? { path: item.path, note: item.note } : { path: item.path },
    );
  }
  if (!Array.isArray(raw.notes)) return null;
  const notes: Array<PullRequestReviewGuideNote> = [];
  for (const item of raw.notes) {
    if (!isRecord(item)) return null;
    const line = asPositiveInt(item.line);
    const noteTitle = asTrimmedNonEmpty(item.title);
    const side = item.side === undefined ? undefined : asSide(item.side);
    if (
      typeof item.path !== "string" ||
      item.path.length === 0 ||
      (item.side !== undefined && !side) ||
      line === null ||
      !noteTitle ||
      typeof item.body !== "string"
    ) {
      return null;
    }
    notes.push({
      path: item.path,
      ...(side ? { side } : {}),
      line,
      title: noteTitle,
      body: item.body,
    });
  }
  if (!Array.isArray(raw.questions)) return null;
  const questions: Array<string> = [];
  for (const q of raw.questions) {
    const trimmed = asTrimmedNonEmpty(q);
    if (!trimmed) return null;
    questions.push(trimmed);
  }
  return {
    title,
    summary: raw.summary,
    attention,
    excerpts,
    files,
    notes,
    questions,
  };
}

function parsePullRequestReviewGuide(raw: unknown): PullRequestReviewGuide | null {
  if (!isRecord(raw)) return null;
  const headSha = asTrimmedNonEmpty(raw.headSha);
  const generatedAt = asTrimmedNonEmpty(raw.generatedAt);
  const modelSelection = parseModelSelection(raw.modelSelection);
  if (!headSha || !generatedAt || !modelSelection || !Array.isArray(raw.stops)) return null;
  const createdBy = raw.createdBy === undefined ? undefined : parseCreator(raw.createdBy);
  if (raw.createdBy !== undefined && !createdBy) return null;
  const agent = raw.agent === undefined ? undefined : parseAgent(raw.agent);
  if (raw.agent !== undefined && !agent) return null;
  const stops: Array<PullRequestReviewGuideStop> = [];
  for (const item of raw.stops) {
    const parsedStop = parseStop(item);
    if (!parsedStop) return null;
    stops.push(parsedStop);
  }
  return {
    headSha,
    generatedAt,
    modelSelection,
    ...(createdBy ? { createdBy } : {}),
    ...(agent ? { agent } : {}),
    stops,
  };
}

function decodeGuide(raw: unknown): PullRequestReviewGuide {
  const parsed = parsePullRequestReviewGuide(raw);
  if (!parsed) {
    throw new Error("Invalid pull request review guide payload.");
  }
  return parsed;
}

function decodeGuideJson(json: string): PullRequestReviewGuide {
  return decodeGuide(JSON.parse(json));
}

function encodeGuideJson(guide: PullRequestReviewGuide): string {
  return JSON.stringify(guide);
}

export interface CloudReviewGuideActor {
  readonly userId: string;
  readonly displayName: string;
  readonly login?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
}

export interface CloudReviewGuideKey {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

export interface CloudReviewGuideReadResult {
  readonly guide: PullRequestReviewGuide | null;
  readonly revision: number;
}

export type CloudReviewGuidePutResult =
  | {
      readonly status: "saved";
      readonly guide: PullRequestReviewGuide;
      readonly revision: number;
    }
  | {
      readonly status: "conflict";
      readonly guide: PullRequestReviewGuide | null;
      readonly revision: number;
    };

type StoredCloudReviewGuideRow = {
  readonly id: string;
  readonly pr_key: string;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly head_sha: string;
  readonly generated_at: string;
  readonly guide_json: string;
  readonly created_by_user_id: string;
  readonly created_by_display_name: string;
  readonly created_by_login: string | null;
  readonly created_by_avatar_url: string | null;
  readonly agent_provider: string | null;
  readonly agent_provider_label: string | null;
  readonly agent_model: string;
  readonly agent_model_label: string | null;
  readonly revision: number | null;
  readonly updated_at: number;
};

export function normalizeCloudReviewGuideKey(input: CloudReviewGuideKey): {
  readonly id: string;
  readonly prKey: string;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
} | null {
  const host = input.host.trim().toLowerCase();
  const repository = input.repository
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
  const number = Number.isInteger(input.number) && input.number > 0 ? input.number : null;
  if (
    !host ||
    host.length > MAX_HOST_CHARS ||
    !repository ||
    !repository.includes("/") ||
    repository.length > MAX_REPOSITORY_CHARS ||
    number === null
  ) {
    return null;
  }
  const prKey = `${host}/${repository}#${number}`;
  return { id: `pr:${prKey}`, prKey, host, repository, number };
}

function guideSelectSql(whereClause = ""): string {
  return `SELECT
    id,
    json_extract(__doc__, '$.pr_key') AS pr_key,
    json_extract(__doc__, '$.host') AS host,
    json_extract(__doc__, '$.repository') AS repository,
    json_extract(__doc__, '$.number') AS number,
    json_extract(__doc__, '$.head_sha') AS head_sha,
    json_extract(__doc__, '$.generated_at') AS generated_at,
    json_extract(__doc__, '$.guide_json') AS guide_json,
    json_extract(__doc__, '$.created_by_user_id') AS created_by_user_id,
    json_extract(__doc__, '$.created_by_display_name') AS created_by_display_name,
    json_extract(__doc__, '$.created_by_login') AS created_by_login,
    json_extract(__doc__, '$.created_by_avatar_url') AS created_by_avatar_url,
    json_extract(__doc__, '$.agent_provider') AS agent_provider,
    json_extract(__doc__, '$.agent_provider_label') AS agent_provider_label,
    json_extract(__doc__, '$.agent_model') AS agent_model,
    json_extract(__doc__, '$.agent_model_label') AS agent_model_label,
    json_extract(__doc__, '$.revision') AS revision,
    json_extract(__doc__, '$.updated_at') AS updated_at
  FROM cloudReviewGuides ${whereClause}`;
}

function buildCreator(actor: CloudReviewGuideActor): PullRequestReviewGuideCreator {
  const displayName = actor.displayName.trim() || actor.login?.trim() || actor.userId;
  const login = actor.login?.trim();
  const avatarUrl = actor.avatarUrl ?? null;
  return {
    userId: actor.userId,
    displayName,
    ...(login ? { login } : {}),
    ...(avatarUrl !== null ? { avatarUrl } : {}),
  };
}

function resolveAgent(guide: PullRequestReviewGuide): PullRequestReviewGuideAgent {
  const existing = guide.agent;
  const model = existing?.model?.trim() || guide.modelSelection.model;
  const provider = existing?.provider?.trim() || guide.modelSelection.instanceId;
  return {
    ...(provider ? { provider } : {}),
    ...(existing?.providerLabel ? { providerLabel: existing.providerLabel } : {}),
    model,
    ...(existing?.modelLabel ? { modelLabel: existing.modelLabel } : {}),
    ...(existing?.options ? { options: existing.options } : {}),
  };
}

export class CloudReviewGuides {
  private readonly sql: SqlStorage;
  private readonly shard: WorkstreamShard;
  constructor(sql: SqlStorage, shard: WorkstreamShard) {
    this.sql = sql;
    this.shard = shard;
  }

  private getRowSync(id: string): StoredCloudReviewGuideRow | null {
    return (
      this.sql.exec<StoredCloudReviewGuideRow>(guideSelectSql("WHERE id = ?"), id).toArray()[0] ??
      null
    );
  }

  private toGuide(row: StoredCloudReviewGuideRow): PullRequestReviewGuide | null {
    try {
      const parsed = decodeGuideJson(row.guide_json);
      const createdBy: PullRequestReviewGuideCreator = parsed.createdBy ?? {
        userId: row.created_by_user_id,
        displayName: row.created_by_display_name,
        ...(row.created_by_login ? { login: row.created_by_login } : {}),
        ...(row.created_by_avatar_url !== null ? { avatarUrl: row.created_by_avatar_url } : {}),
      };
      const agent: PullRequestReviewGuideAgent = parsed.agent ?? {
        ...(row.agent_provider ? { provider: row.agent_provider } : {}),
        ...(row.agent_provider_label ? { providerLabel: row.agent_provider_label } : {}),
        model: row.agent_model,
        ...(row.agent_model_label ? { modelLabel: row.agent_model_label } : {}),
      };
      return {
        ...parsed,
        createdBy,
        agent,
      };
    } catch {
      return null;
    }
  }

  getWithRevisionSync(key: CloudReviewGuideKey): CloudReviewGuideReadResult {
    const normalized = normalizeCloudReviewGuideKey(key);
    if (!normalized) return { guide: null, revision: 0 };
    const row = this.getRowSync(normalized.id);
    if (!row) return { guide: null, revision: 0 };
    const revision =
      typeof row.revision === "number" && Number.isInteger(row.revision) && row.revision > 0
        ? row.revision
        : 1;
    return { guide: this.toGuide(row), revision };
  }

  getSync(key: CloudReviewGuideKey): PullRequestReviewGuide | null {
    return this.getWithRevisionSync(key).guide;
  }

  async put(
    input: CloudReviewGuideKey & {
      readonly guide: unknown;
      readonly expectedRevision?: number | undefined;
    },
    actor: CloudReviewGuideActor,
  ): Promise<CloudReviewGuidePutResult> {
    const normalized = normalizeCloudReviewGuideKey(input);
    if (!normalized) {
      throw new Error("Invalid pull request review guide key.");
    }
    if (
      input.expectedRevision !== undefined &&
      (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0)
    ) {
      throw new Error("expectedRevision must be a non-negative integer.");
    }
    let decoded: PullRequestReviewGuide;
    try {
      decoded = decodeGuide(input.guide);
    } catch {
      throw new Error("Invalid pull request review guide payload.");
    }
    const createdBy = buildCreator(actor);
    const agent = resolveAgent(decoded);
    const stored: PullRequestReviewGuide = {
      ...decoded,
      createdBy,
      agent,
    };
    const guideJson = encodeGuideJson(stored);
    if (new TextEncoder().encode(guideJson).byteLength > MAX_GUIDE_JSON_BYTES) {
      throw new Error("Pull request review guide exceeds the maximum allowed size.");
    }

    const now = Date.now();
    const baseDocFields = {
      pr_key: normalized.prKey,
      host: normalized.host,
      repository: normalized.repository,
      number: normalized.number,
      head_sha: stored.headSha,
      generated_at: stored.generatedAt,
      guide_json: guideJson,
      created_by_user_id: actor.userId,
      created_by_display_name: createdBy.displayName,
      created_by_login: createdBy.login ?? null,
      created_by_avatar_url: createdBy.avatarUrl ?? null,
      agent_provider: agent.provider ?? null,
      agent_provider_label: agent.providerLabel ?? null,
      agent_model: agent.model,
      agent_model_label: agent.modelLabel ?? null,
      updated_at: now,
    };

    return await this.shard.write(async (db): Promise<CloudReviewGuidePutResult> => {
      const existing = this.getRowSync(normalized.id);
      const currentRevision = existing
        ? typeof existing.revision === "number" &&
          Number.isInteger(existing.revision) &&
          existing.revision > 0
          ? existing.revision
          : 1
        : 0;
      if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
        return {
          status: "conflict",
          guide: existing ? this.toGuide(existing) : null,
          revision: currentRevision,
        };
      }
      const nextRevision = currentRevision + 1;
      const docFields = { ...baseDocFields, revision: nextRevision };
      if (existing) {
        await db.patch("cloudReviewGuides", normalized.id, docFields);
      } else {
        await db.insert(
          "cloudReviewGuides",
          {
            _id: normalized.id,
            _creationTime: now,
            ...docFields,
          },
          { allowExplicitId: true },
        );
      }
      return { status: "saved", guide: stored, revision: nextRevision };
    });
  }
}
