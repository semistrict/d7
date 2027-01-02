import {
  PullRequestReviewGuide,
  type PullRequestReviewGuideAgent,
  type PullRequestReviewGuideCreator,
} from "@t3tools/contracts/pullRequestReviewGuide";
import * as Schema from "effect/Schema";
import type { WorkstreamShard } from "../workstreams/lunora.ts";

const MAX_GUIDE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_HOST_CHARS = 255;
const MAX_REPOSITORY_CHARS = 512;

const decodeGuide = Schema.decodeUnknownSync(PullRequestReviewGuide);
const decodeGuideJson = Schema.decodeUnknownSync(Schema.fromJsonString(PullRequestReviewGuide));
const encodeGuideJson = Schema.encodeSync(Schema.fromJsonString(PullRequestReviewGuide));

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
