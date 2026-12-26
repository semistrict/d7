import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FinishedTurn, ThreadRecap } from "@t3tools/contracts/dockyardProtocol";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";

/** Linking many finished threads at once must not start as many model calls. */
const CONCURRENT_RECAPS = 2;
const RECENT_USER_MESSAGES = 4;
const RECENT_AGENT_MESSAGES = 3;

/** Says where a thread stands after a turn, for the workstreams it is in. */
export class ThreadRecaps extends Context.Service<
  ThreadRecaps,
  {
    /** Null when no model could write one. The thread then goes without until its next turn. */
    readonly write: (input: {
      readonly thread: Pick<
        OrchestrationV2ThreadShell,
        "id" | "projectId" | "title" | "worktreePath"
      >;
      readonly turn: FinishedTurn;
      readonly previous: ThreadRecap | null;
    }) => Effect.Effect<ThreadRecap | null>;
  }
>()("t3/cloud/ThreadRecaps") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const writers = yield* Semaphore.make(CONCURRENT_RECAPS);

  const recentMessages = Effect.fn("ThreadRecaps.recentMessages")(function* (threadId: ThreadId) {
    const recent = (role: "user" | "assistant", limit: number) =>
      projections.getThreadRecords(threadId, ["messages"], {
        messageRoles: [role],
        recentMessageLimit: limit,
      });
    // Read apart, because one turn can write more messages than the user sent in a day.
    const [user, agent] = yield* Effect.all([
      recent("user", RECENT_USER_MESSAGES),
      recent("assistant", RECENT_AGENT_MESSAGES),
    ]);
    return [...user.messages, ...agent.messages]
      .filter(({ text }) => text.trim() !== "")
      .toSorted((a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds)
      .map(({ role, text }) => ({ role: role === "user" ? role : ("assistant" as const), text }));
  });

  const write: ThreadRecaps["Service"]["write"] = Effect.fn("ThreadRecaps.write")(
    function* ({ thread, turn, previous }) {
      const project = yield* projects.get(thread.projectId);
      const messages = yield* recentMessages(thread.id);
      if (Option.isNone(project) || messages.length === 0) return null;
      const { settings } = resolveProjectSettings(
        yield* serverSettings.getSettings,
        thread.projectId,
      );
      // Storage cleanup removes worktrees but keeps the path; CLIs cannot spawn in a missing cwd.
      const { worktreePath } = thread;
      const inWorktree =
        worktreePath !== null &&
        (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
      const recap = yield* textGeneration.generateThreadRecap({
        cwd: inWorktree ? worktreePath : project.value.workspaceRoot,
        title: thread.title,
        messages,
        ...(previous?.done ? { previouslyDone: previous.done } : {}),
        ...(turn.outcome === "failed" ? { failure: turn.error ?? "No reason was given." } : {}),
        modelSelection: settings.textGenerationModelSelection,
        projectId: thread.projectId,
      });
      return { turnId: turn.id, ...recap };
    },
    writers.withPermit,
    (effect, { thread }) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("writing the recap of a thread failed", {
            threadId: thread.id,
            cause,
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  return ThreadRecaps.of({ write });
});

export const layer = Layer.effect(ThreadRecaps, make);
