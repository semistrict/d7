import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { SidePanelPluginId } from "@t3tools/contracts/sidePanel";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

export class SidePanelApprovalError extends Schema.TaggedError<SidePanelApprovalError>()(
  "SidePanelApprovalError",
  { operation: Schema.Literals(["read", "save"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not ${this.operation} whether a side panel is trusted.`;
  }
}

const Plugin = Schema.Struct({ projectId: ProjectId, pluginId: SidePanelPluginId });

/** The digest of each side panel command a person trusted, per project. */
export class SidePanelApprovals extends Context.Service<
  SidePanelApprovals,
  {
    readonly approved: (
      plugin: typeof Plugin.Type,
    ) => Effect.Effect<string | null, SidePanelApprovalError>;
    readonly approve: (
      plugin: typeof Plugin.Type,
      digest: string,
    ) => Effect.Effect<void, SidePanelApprovalError>;
  }
>()("t3/sidePanels/SidePanelApprovals") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const findDigest = SqlSchema.findOneOption({
    Request: Plugin,
    Result: Schema.Struct({ digest: Schema.String }),
    execute: ({ projectId, pluginId }) => sql`
      SELECT config_hash AS "digest"
      FROM side_panel_approvals
      WHERE project_id = ${projectId} AND plugin_id = ${pluginId}
    `,
  });

  return SidePanelApprovals.of({
    approved: Effect.fn("SidePanelApprovals.approved")(function* (plugin) {
      const row = yield* findDigest(plugin).pipe(
        Effect.mapError((cause) => new SidePanelApprovalError({ operation: "read", cause })),
      );
      return Option.isSome(row) ? row.value.digest : null;
    }),
    approve: Effect.fn("SidePanelApprovals.approve")(function* ({ projectId, pluginId }, digest) {
      const approvedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO side_panel_approvals (project_id, plugin_id, config_hash, approved_at)
        VALUES (${projectId}, ${pluginId}, ${digest}, ${approvedAt})
        ON CONFLICT (project_id, plugin_id)
        DO UPDATE SET config_hash = excluded.config_hash, approved_at = excluded.approved_at
      `.pipe(Effect.mapError((cause) => new SidePanelApprovalError({ operation: "save", cause })));
    }),
  });
});

export const layer = Layer.effect(SidePanelApprovals, make);
