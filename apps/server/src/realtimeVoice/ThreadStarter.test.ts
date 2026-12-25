import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadStarter from "./ThreadStarter.ts";

const project = {
  id: ProjectId.make("project"),
  title: "d7",
  workspaceRoot: "/repo",
} as Project;
const defaultModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "preferred",
};

const setup = (options: { readonly plainFolder: boolean }) => {
  const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
  const layer = ThreadStarter.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
          isNonGitProject: () => Effect.succeed(options.plainFolder),
          resolveClientWorkspaceStrategy: ({
            workspaceStrategy,
          }: Pick<ThreadLaunchService.ThreadLaunchInput, "workspaceStrategy">) =>
            Effect.succeed(options.plainFolder ? { type: "root" } : workspaceStrategy),
          checkWorktreeBase: () => Effect.void,
          launch: (input: ThreadLaunchService.ThreadLaunchInput) =>
            Effect.sync(() => {
              launched.push(input);
              return { threadId: ThreadId.make("started") };
            }),
        } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([
            {
              instanceId: ProviderInstanceId.make("codex"),
              enabled: true,
              status: "ready",
              models: [{ slug: "first" }],
            },
          ]),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        ServerSettings.layerTest({
          defaultModelSelection,
          defaultRuntimeMode: "approval-required",
        }),
        Layer.succeed(GitVcsDriver.GitVcsDriver, {
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("trunk"),
          resolveCommit: () => Effect.succeed({ commitSha: "abc" }),
        } as unknown as GitVcsDriver.GitVcsDriver["Service"]),
      ),
    ),
  );
  const start = (workspace: ThreadStarter.StartedWorkspace) =>
    ThreadStarter.ThreadStarter.pipe(
      Effect.flatMap((starter) =>
        starter.start({ project, title: "Fix login", prompt: "Fix the login bug", workspace }),
      ),
      Effect.provide(layer),
    );
  return { launched, start };
};

it.effect("starts voice work on a fresh branch with the user's own defaults", () =>
  Effect.gen(function* () {
    const { launched, start } = setup({ plainFolder: false });
    expect(yield* start("worktree")).toEqual({
      threadId: "started",
      workspace: "worktree",
      startedFrom: "origin/trunk",
    });
    yield* start("project_folder");
    expect(launched).toMatchObject([
      {
        workspaceStrategy: { type: "worktree", baseRef: "origin/trunk", startFromOrigin: true },
        modelSelection: defaultModelSelection,
        runtimeMode: "approval-required",
        initialMessage: { text: "Fix the login bug" },
      },
      { workspaceStrategy: { type: "root" } },
    ]);
  }),
);

it.effect("says when a project without Git runs in its own folder", () =>
  Effect.gen(function* () {
    const { start } = setup({ plainFolder: true });
    expect(yield* start("worktree")).toMatchObject({ workspace: "project_folder" });
  }),
);
