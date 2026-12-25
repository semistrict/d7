import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Project } from "@t3tools/contracts/project";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { createModelSelection } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { resolveDefaultWorktreeBaseRef } from "../git/defaultWorktreeBase.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/** `worktree` is a fresh branch in its own folder; `project_folder` is the checkout the user has open. */
export type StartedWorkspace = "worktree" | "project_folder";

export class ThreadStarterError extends Schema.TaggedError<ThreadStarterError>()(
  "ThreadStarterError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/** Starts threads the user asks for by voice, with their project's defaults. */
export class ThreadStarter extends Context.Service<
  ThreadStarter,
  {
    readonly start: (input: {
      readonly project: Project;
      readonly title: string;
      readonly prompt?: string | undefined;
      readonly workspace: StartedWorkspace;
    }) => Effect.Effect<
      {
        readonly threadId: ThreadId;
        /** Where it really runs: a project without a Git repository has no worktrees. */
        readonly workspace: StartedWorkspace;
        readonly startedFrom: string | null;
      },
      ThreadStarterError
    >;
  }
>()("t3/realtimeVoice/ThreadStarter") {}

const make = Effect.gen(function* () {
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitVcsDriver.GitVcsDriver;

  const workspaceStrategy = Effect.fn("ThreadStarter.workspaceStrategy")(function* (
    project: Project,
    workspace: StartedWorkspace,
  ) {
    if (workspace === "project_folder") return { type: "root" as const };
    const plainFolder = yield* launches.isNonGitProject(project.id);
    return yield* launches.resolveClientWorkspaceStrategy({
      projectId: project.id,
      workspaceStrategy: {
        type: "worktree",
        startFromOrigin: true,
        ...(plainFolder
          ? {}
          : { baseRef: yield* resolveDefaultWorktreeBaseRef(git, project.workspaceRoot) }),
      },
    });
  });

  const start = Effect.fn("ThreadStarter.start")(
    function* (input: Parameters<ThreadStarter["Service"]["start"]>[0]) {
      const { project } = input;
      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings,
        project.id,
        project,
      ).settings;
      const providers = yield* registry.getProviders;
      const usable = providers.filter(({ enabled, models }) => enabled && models.length > 0);
      const anyProvider = usable.find(({ status }) => status === "ready") ?? usable[0];
      const modelSelection =
        resolveNewThreadModelSelection({
          defaultSelection: settings.defaultModelSelection,
          fallbackSelection: settings.fallbackModelSelection,
          providers,
          settings,
          projectId: project.id,
          now: DateTime.toEpochMillis(yield* DateTime.now),
        }).selection ??
        (anyProvider === undefined
          ? null
          : createModelSelection(anyProvider.instanceId, anyProvider.models[0]!.slug));
      if (modelSelection === null) {
        return yield* new ThreadStarterError({
          message: "No enabled provider with an available model is ready.",
        });
      }
      const strategy = yield* workspaceStrategy(project, input.workspace);
      yield* launches.checkWorktreeBase({ projectId: project.id, workspaceStrategy: strategy });
      const { threadId } = yield* launches.launch({
        commandId: CommandId.make(`live-voice-${yield* randomUuidV4}`),
        projectId: project.id,
        title: input.title,
        titleRenamed: true,
        modelSelection,
        runtimeMode: settings.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: strategy,
        ...(input.prompt === undefined
          ? {}
          : {
              initialMessage: {
                messageId: MessageId.make(`live-voice-msg-${yield* randomUuidV4}`),
                text: input.prompt,
                attachments: [],
              },
            }),
        createdBy: "user",
        creationSource: "web",
      });
      return strategy.type === "worktree"
        ? { threadId, workspace: "worktree" as const, startedFrom: strategy.baseRef }
        : { threadId, workspace: "project_folder" as const, startedFrom: null };
    },
    Effect.mapError((error) =>
      error._tag === "ThreadStarterError"
        ? error
        : new ThreadStarterError({
            message: `Could not start the thread: ${error.message}`,
            cause: error,
          }),
    ),
  );

  return ThreadStarter.of({ start });
});

export const layer = Layer.effect(ThreadStarter, make);
