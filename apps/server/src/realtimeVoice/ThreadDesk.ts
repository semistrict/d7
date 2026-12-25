import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { CommandId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { isMiniOrbThreadId } from "@t3tools/contracts/realtimeVoice";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { projectThreadAwarenessV2, subagentUserWait } from "@t3tools/shared/agentAwareness";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { isSnoozed } from "../orchestration-v2/ProjectionStore.ts";
import { truncateSnippet } from "../orchestration-v2/threadWatch.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";

const MAX_WAITING = 8;
const MAX_LISTED = 6;
const REQUEST_TEXT_MAX_CHARS = 600;

interface DeskThread {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly project: string;
  readonly minutesAgo: number;
}

type DeskRequest =
  | { readonly kind: "approval"; readonly requestId: string; readonly asks: string }
  | {
      readonly kind: "question";
      readonly requestId: string;
      readonly questions: ReadonlyArray<{
        readonly questionId: string;
        readonly question: string;
        readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
        readonly pickSeveral: boolean;
        readonly ownWordsAllowed: boolean;
      }>;
    }
  /** Secrets, sign-ins and links: a voice cannot answer these. */
  | { readonly kind: "only_in_app"; readonly asks: string };

export interface ThreadBriefing {
  readonly needsYou: ReadonlyArray<DeskThread & { readonly request: DeskRequest }>;
  readonly failed: ReadonlyArray<DeskThread & { readonly error: string | null }>;
  readonly running: ReadonlyArray<DeskThread>;
  readonly finished: ReadonlyArray<DeskThread & { readonly lastMessage: string | null }>;
  /** Full counts; the lists above hold only the first few. */
  readonly counts: {
    readonly needsYou: number;
    readonly failed: number;
    readonly running: number;
    readonly finished: number;
  };
}

export interface SpokenAnswer {
  readonly questionId: string;
  readonly values: ReadonlyArray<string>;
}

export type ThreadReply =
  | { readonly type: "approve" }
  | { readonly type: "decline" }
  | { readonly type: "answer"; readonly answers: ReadonlyArray<SpokenAnswer> };

export class ThreadDeskError extends Schema.TaggedError<ThreadDeskError>()("ThreadDeskError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

type RequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "approval_request" | "user_input_request" }
>;

/** What the thread waits on the user for, or null. A subagent's plain question is its parent's to answer. */
function userWait(
  thread: OrchestrationV2ThreadShell,
): { readonly requestId: RuntimeRequestId | null } | null {
  const request = thread.pendingRuntimeRequest;
  if (thread.lineage.relationshipToParent === "subagent") {
    const wait = subagentUserWait(thread);
    return wait === null ? null : { requestId: wait.id === request?.id ? request.id : null };
  }
  if (request !== null && request.kind !== "auth_refresh") return { requestId: request.id };
  return thread.pendingBackgroundTasks?.some((task) => task.needsUserAction === true)
    ? { requestId: null }
    : null;
}

function approvalText(item: Extract<RequestItem, { readonly type: "approval_request" }>): string {
  const parts = [item.appName, item.title, item.prompt, item.reason].flatMap((part) =>
    part?.trim() ? [part.trim()] : [],
  );
  return truncateSnippet(
    parts.length === 0 ? item.requestKind : [...new Set(parts)].join(" - "),
    REQUEST_TEXT_MAX_CHARS,
  );
}

function describeRequest(item: RequestItem): DeskRequest {
  if (item.type === "approval_request") {
    // Some approvals only take a choice the voice does not offer, such as "always allow".
    return item.options !== undefined && !item.options.some(({ decision }) => decision === "accept")
      ? { kind: "only_in_app", asks: approvalText(item) }
      : { kind: "approval", requestId: item.requestId, asks: approvalText(item) };
  }
  return {
    kind: "question",
    requestId: item.requestId,
    questions: item.questions.map((question) => ({
      questionId: question.id,
      question: truncateSnippet(question.question, REQUEST_TEXT_MAX_CHARS),
      options: question.options.map(({ label, description }) => ({
        label,
        description: truncateSnippet(description),
      })),
      pickSeveral: question.multiSelect === true,
      ownWordsAllowed: question.allowCustomAnswer !== false,
    })),
  };
}

const sameWords = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

/** Turns spoken choices into what the provider expects: option values, or the user's own words. */
function resolveSpokenAnswers(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  spoken: ReadonlyArray<SpokenAnswer>,
):
  | { readonly ok: true; readonly answers: Record<string, string | ReadonlyArray<string>> }
  | { readonly ok: false; readonly message: string } {
  const unknown = spoken.find(({ questionId }) => !questions.some(({ id }) => id === questionId));
  if (unknown !== undefined) {
    return { ok: false, message: `No question has the id "${unknown.questionId}".` };
  }
  const answers: Record<string, string | ReadonlyArray<string>> = {};
  for (const question of questions) {
    const said = (spoken.find(({ questionId }) => questionId === question.id)?.values ?? []).filter(
      (value) => value.trim().length > 0,
    );
    if (said.length === 0) {
      if (question.required === false) continue;
      return { ok: false, message: `Still needs an answer: ${question.question}` };
    }
    const chosen = said.flatMap((value) => {
      const option =
        question.options.find((candidate) => candidate.value === value) ??
        question.options.find((candidate) => sameWords(candidate.label, value));
      return option === undefined ? [] : [option.value ?? option.label];
    });
    const labels = question.options.map(({ label }) => label).join(", ");
    if (chosen.length !== said.length) {
      if (question.allowCustomAnswer === false) {
        return { ok: false, message: `"${question.question}" only takes: ${labels}` };
      }
      answers[question.id] = said.join(", ");
      continue;
    }
    const picked = [...new Set(chosen)];
    if (question.multiSelect === true) {
      if (picked.length < (question.minSelections ?? 1)) {
        return {
          ok: false,
          message: `"${question.question}" needs at least ${question.minSelections} of: ${labels}`,
        };
      }
      answers[question.id] = picked;
    } else if (picked.length === 1) {
      answers[question.id] = picked[0]!;
    } else {
      return { ok: false, message: `"${question.question}" takes one of: ${labels}` };
    }
  }
  return { ok: true, answers };
}

/** Where the user's threads stand, and the user's replies to the ones waiting on them. */
export class ThreadDesk extends Context.Service<
  ThreadDesk,
  {
    readonly brief: () => Effect.Effect<ThreadBriefing, ThreadDeskError>;
    readonly reply: (input: {
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly reply: ThreadReply;
    }) => Effect.Effect<{ readonly threadId: ThreadId; readonly title: string }, ThreadDeskError>;
  }
>()("t3/realtimeVoice/ThreadDesk") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;

  const readRequest = Effect.fn("ThreadDesk.readRequest")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRequestIds: [requestId],
      turnItemTypes: ["approval_request", "user_input_request"],
    });
    return turnItems.find(
      (item): item is RequestItem =>
        (item.type === "approval_request" || item.type === "user_input_request") &&
        item.requestId === requestId,
    );
  });

  const brief = Effect.fn("ThreadDesk.brief")(
    function* () {
      const environmentId = yield* environment.getEnvironmentId;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      // A settled thread can still be running or waiting, so live ones are read as well.
      const [open, live, projectSnapshot] = yield* Effect.all([
        threads.getShellSnapshot({ location: "active", unsettledOnly: true }),
        threads.getShellSnapshot({ location: "active", activityCandidatesOnly: true }),
        projects.snapshot,
      ]);
      const projectById = new Map(projectSnapshot.projects.map((entry) => [entry.id, entry]));
      const shells = [
        ...new Map([...open.threads, ...live.threads].map((shell) => [shell.id, shell])).values(),
      ].filter((shell) => shell.deletedAt === null && !isMiniOrbThreadId(shell.id));

      const describe = (
        shell: OrchestrationV2ThreadShell,
        since = shell.updatedAt,
      ): DeskThread => ({
        threadId: shell.id,
        title: shell.title,
        project: projectById.get(shell.projectId)?.title ?? "",
        minutesAgo: Math.max(0, Math.round((now - DateTime.toEpochMillis(since)) / 60_000)),
      });
      const newestFirst = <T extends DeskThread>(entries: ReadonlyArray<T>) =>
        entries.toSorted((left, right) => left.minutesAgo - right.minutesAgo);

      const waiting: Array<{
        readonly shell: OrchestrationV2ThreadShell;
        readonly requestId: RuntimeRequestId | null;
      }> = [];
      const failed: Array<ThreadBriefing["failed"][number]> = [];
      const running: Array<DeskThread> = [];
      const finished: Array<ThreadBriefing["finished"][number]> = [];
      for (const shell of shells) {
        const wait = userWait(shell);
        if (wait !== null) {
          waiting.push({ shell, requestId: wait.requestId });
          continue;
        }
        const project = projectById.get(shell.projectId);
        if (project === undefined || !isListedThreadLineage(shell.lineage)) continue;
        const phase = projectThreadAwarenessV2({ environmentId, project, thread: shell })?.phase;
        if (phase === "running" || phase === "starting") {
          running.push(describe(shell, shell.activityRunStartedAt ?? shell.updatedAt));
        } else if ((phase === "failed" || phase === "completed") && !isSnoozed(shell, now)) {
          const thread = describe(shell, shell.latestRunCompletedAt ?? shell.updatedAt);
          if (phase === "failed") {
            failed.push({
              ...thread,
              error: shell.lastError ? truncateSnippet(shell.lastError) : null,
            });
          } else {
            const last = shell.latestVisibleMessage;
            finished.push({
              ...thread,
              lastMessage: last?.role === "assistant" ? truncateSnippet(last.text) : null,
            });
          }
        }
      }

      const askedAt = ({ shell }: (typeof waiting)[number]) =>
        shell.pendingRuntimeRequest?.createdAt ?? shell.updatedAt;
      const needsYou = yield* Effect.forEach(
        waiting
          .toSorted((left, right) => DateTime.Order(askedAt(left), askedAt(right)))
          .slice(0, MAX_WAITING),
        ({ shell, requestId }) =>
          Effect.gen(function* () {
            const thread = describe(shell, askedAt({ shell, requestId }));
            const item =
              requestId === null || shell.pendingRuntimeRequest?.userOnly === true
                ? undefined
                : yield* readRequest(shell.id, requestId);
            const request: DeskRequest =
              item === undefined
                ? {
                    kind: "only_in_app",
                    asks:
                      shell.pendingBackgroundTasks?.find((task) => task.needsUserAction === true)
                        ?.description ?? "A step only the user can do, such as a sign-in.",
                  }
                : describeRequest(item);
            return { ...thread, request };
          }),
        { concurrency: 4 },
      );
      return {
        needsYou,
        failed: newestFirst(failed).slice(0, MAX_LISTED),
        running: newestFirst(running).slice(0, MAX_LISTED),
        finished: newestFirst(finished).slice(0, MAX_LISTED),
        counts: {
          needsYou: waiting.length,
          failed: failed.length,
          running: running.length,
          finished: finished.length,
        },
      } satisfies ThreadBriefing;
    },
    Effect.mapError(
      (cause) => new ThreadDeskError({ message: "Could not read the threads.", cause }),
    ),
  );

  const reply = Effect.fn("ThreadDesk.reply")(function* (
    input: Parameters<ThreadDesk["Service"]["reply"]>[0],
  ) {
    const { threadId, requestId } = input;
    const failedTo = (what: string) => (cause: { readonly message: string }) =>
      new ThreadDeskError({ message: `Could not ${what}: ${cause.message}`, cause });
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(failedTo("read the thread")));
    if (shell === null) return yield* new ThreadDeskError({ message: "No such thread." });
    if (shell.pendingRuntimeRequest?.id === requestId && shell.pendingRuntimeRequest.userOnly) {
      return yield* new ThreadDeskError({
        message: "Only the user can answer this one, in the thread itself.",
      });
    }
    const item = yield* readRequest(threadId, requestId).pipe(
      Effect.mapError(failedTo("read the request")),
    );
    if (item === undefined) {
      return yield* new ThreadDeskError({ message: "That thread has no such request." });
    }
    if ((item.type === "user_input_request") !== (input.reply.type === "answer")) {
      return yield* new ThreadDeskError({
        message:
          item.type === "user_input_request"
            ? "This is a question: send answers, not a decision."
            : "This is an approval: send a decision, not answers.",
      });
    }
    const resolved =
      item.type === "user_input_request" && input.reply.type === "answer"
        ? resolveSpokenAnswers(item.questions, input.reply.answers)
        : null;
    if (resolved?.ok === false) return yield* new ThreadDeskError({ message: resolved.message });
    yield* threads
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(`live-voice-${yield* randomUuidV4}`),
        threadId,
        requestId,
        ...(resolved === null
          ? {
              decision: input.reply.type === "approve" ? ("accept" as const) : ("decline" as const),
            }
          : { answers: resolved.answers }),
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.mapError(failedTo("send the reply")));
    return { threadId, title: shell.title };
  });

  return ThreadDesk.of({ brief, reply });
});

export const layer = Layer.effect(ThreadDesk, make);
