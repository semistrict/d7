import {
  ProjectId,
  SidePanelError,
  type SidePanelPluginConfig,
  SidePanelPluginId,
  canonicalJsonDigest,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

export class SidePanelApprovals extends Context.Service<
  SidePanelApprovals,
  {
    readonly isApproved: (input: {
      readonly projectId: ProjectId;
      readonly config: SidePanelPluginConfig;
    }) => Effect.Effect<boolean, SidePanelError>;
    readonly approve: (input: {
      readonly projectId: ProjectId;
      readonly config: SidePanelPluginConfig;
    }) => Effect.Effect<void, SidePanelError>;
  }
>()("t3/sidePanels/SidePanelApprovals") {}

/** Covers every execution-relevant field so editing a panel's command/env re-prompts approval. */
export function sidePanelConfigDigest(config: SidePanelPluginConfig): string {
  const sortedEnv = config.env
    ? Object.fromEntries(Object.entries(config.env).toSorted(([a], [b]) => a.localeCompare(b)))
    : undefined;
  return canonicalJsonDigest({
    id: config.id,
    command: config.command,
    cwd: config.cwd ?? null,
    env: sortedEnv ?? null,
    port: config.port ?? null,
    readyPath: config.readyPath ?? null,
    // Left out when absent, so approvals saved before this field existed still match.
    ...(config.addedByAgent === undefined
      ? {}
      : { addedByAgent: { worktreePath: config.addedByAgent.worktreePath ?? null } }),
  });
}

const approvalFailed = (operation: string, cause: unknown) =>
  new SidePanelError({
    reason: "execution-failed",
    message: `Could not ${operation} side panel approval.`,
    cause,
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findHash = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: ProjectId, pluginId: SidePanelPluginId }),
    Result: Schema.Struct({ configHash: Schema.String }),
    execute: ({ projectId, pluginId }) => sql`
      SELECT config_hash AS "configHash"
      FROM side_panel_approvals
      WHERE project_id = ${projectId} AND plugin_id = ${pluginId}
    `,
  });

  const isApproved: SidePanelApprovals["Service"]["isApproved"] = Effect.fn(
    "SidePanelApprovals.isApproved",
  )(function* ({ projectId, config }) {
    const existing = yield* findHash({ projectId, pluginId: config.id }).pipe(
      Effect.mapError((cause) => approvalFailed("read", cause)),
    );
    if (existing._tag === "None") return false;
    return existing.value.configHash === sidePanelConfigDigest(config);
  });

  const approve: SidePanelApprovals["Service"]["approve"] = Effect.fn("SidePanelApprovals.approve")(
    function* ({ projectId, config }) {
      const hash = sidePanelConfigDigest(config);
      const approvedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO side_panel_approvals (project_id, plugin_id, config_hash, approved_at)
        VALUES (${projectId}, ${config.id}, ${hash}, ${approvedAt})
        ON CONFLICT (project_id, plugin_id)
        DO UPDATE SET config_hash = excluded.config_hash, approved_at = excluded.approved_at
      `.pipe(Effect.mapError((cause) => approvalFailed("save", cause)));
    },
  );

  return SidePanelApprovals.of({ isApproved, approve });
});

export const layer = Layer.effect(SidePanelApprovals, make);
