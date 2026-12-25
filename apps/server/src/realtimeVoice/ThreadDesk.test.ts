import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadDesk from "./ThreadDesk.ts";

const projectId = ProjectId.make("project");
const updatedAt = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const shell = (id: string, overrides: Partial<OrchestrationV2ThreadShell>) =>
  ({
    id: ThreadId.make(id),
    projectId,
    title: id,
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    },
    modelSelection: { instanceId: "codex", model: "test" },
    status: "completed",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestVisibleMessage: null,
    settledOverride: null,
    archivedAt: null,
    deletedAt: null,
    updatedAt,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const pending = (
  id: string,
  kind: "command" | "user_input",
  userOnly = false,
): Partial<OrchestrationV2ThreadShell> => ({
  status: "running",
  activityRunStatus: "waiting",
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make(id),
    kind,
    createdAt: updatedAt,
    ...(userOnly ? { userOnly } : {}),
  },
});

const subagentOf = (id: string, parent: string): OrchestrationV2ThreadShell["lineage"] => ({
  rootThreadId: ThreadId.make(parent),
  parentThreadId: ThreadId.make(parent),
  relationshipToParent: "subagent",
});

const items = [
  { type: "approval_request", requestId: "deploy", requestKind: "command", prompt: "Run deploy" },
  {
    type: "user_input_request",
    requestId: "which-fix",
    questions: [
      {
        id: "fix",
        header: "Fix",
        question: "Which fix?",
        options: [
          { label: "Small patch", description: "Quick", value: "patch" },
          { label: "Rewrite", description: "Slow", value: "rewrite" },
        ],
        allowCustomAnswer: false,
      },
    ],
  },
] as unknown as ReadonlyArray<OrchestrationV2TurnItem>;

const deskWith = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  sent: Array<OrchestrationV2ServerCommand> = [],
) =>
  ThreadDesk.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ThreadManagement.ThreadManagementService, {
          getShellSnapshot: () => Effect.succeed({ threads }),
          getThreadShell: (id: ThreadId) =>
            Effect.succeed(threads.find((thread) => thread.id === id) ?? null),
          getThreadRecords: () => Effect.succeed({ turnItems: items }),
          dispatch: (command: OrchestrationV2ServerCommand) =>
            Effect.sync(() => {
              sent.push(command);
              return { sequence: 1 };
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Layer.succeed(ProjectService.ProjectService, {
          snapshot: Effect.succeed({ projects: [{ id: projectId, title: "hotbed" }] }),
        } as unknown as ProjectService.ProjectService["Service"]),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env")),
        }),
      ),
    ),
  );

it.effect("briefs on what needs the user, and leaves a subagent's question to its parent", () =>
  Effect.gen(function* () {
    const desk = yield* ThreadDesk.ThreadDesk;
    const briefing = yield* desk.brief();
    expect(
      briefing.needsYou.map(({ threadId, request }) => [threadId, request.kind]).toSorted(),
    ).toEqual([
      ["approval", "approval"],
      ["child-approval", "approval"],
      ["question", "question"],
      ["secret", "only_in_app"],
    ]);
    expect(briefing.failed.map(({ threadId, error }) => [threadId, error])).toEqual([
      ["failed", "Out of disk"],
    ]);
    expect(briefing.running.map(({ threadId }) => threadId)).toEqual(["running"]);
    expect(briefing.finished.map(({ threadId }) => threadId)).toEqual(["finished"]);
  }).pipe(
    Effect.provide(
      deskWith([
        shell("approval", pending("deploy", "command")),
        shell("question", pending("which-fix", "user_input")),
        shell("secret", pending("token", "user_input", true)),
        shell("child-approval", {
          ...pending("deploy", "command"),
          lineage: subagentOf("child-approval", "running"),
        }),
        shell("child-question", {
          ...pending("which-fix", "user_input"),
          lineage: subagentOf("child-question", "running"),
        }),
        shell("failed", { status: "failed", lastError: "Out of disk" }),
        shell("running", { status: "running" }),
        shell("finished", {}),
      ]),
    ),
  ),
);

it.effect("sends the user's own reply, and refuses what a voice must not answer", () => {
  const sent: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const desk = yield* ThreadDesk.ThreadDesk;
    const reply = (threadId: string, requestId: string, said: ThreadDesk.ThreadReply) =>
      desk.reply({
        threadId: ThreadId.make(threadId),
        requestId: RuntimeRequestId.make(requestId),
        reply: said,
      });
    const picks = (...values: ReadonlyArray<string>): ThreadDesk.ThreadReply => ({
      type: "answer",
      answers: [{ questionId: "fix", values }],
    });

    const secret = yield* Effect.flip(reply("secret", "token", picks("hunter2")));
    expect(secret.message).toContain("Only the user");
    // An approval kind must match, so a question never becomes a blank approval.
    yield* Effect.flip(reply("question", "which-fix", { type: "approve" }));
    yield* Effect.flip(reply("approval", "deploy", picks("Rewrite")));
    const offMenu = yield* Effect.flip(reply("question", "which-fix", picks("something else")));
    expect(offMenu.message).toContain("Small patch, Rewrite");
    expect(sent).toEqual([]);

    yield* reply("question", "which-fix", picks("small patch"));
    yield* reply("approval", "deploy", { type: "decline" });
    yield* reply("approval", "deploy", { type: "approve" });
    expect(
      sent.map((command) =>
        command.type === "runtime-request.respond" ? (command.answers ?? command.decision) : null,
      ),
    ).toEqual([{ fix: "patch" }, "decline", "accept"]);
  }).pipe(
    Effect.provide(
      deskWith(
        [
          shell("approval", pending("deploy", "command")),
          shell("question", pending("which-fix", "user_input")),
          shell("secret", pending("token", "user_input", true)),
        ],
        sent,
      ),
    ),
  );
});
