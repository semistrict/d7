import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import type {
  WorkstreamThreadFacts,
  WorkstreamThreadState,
  WorkstreamThreadTodo,
} from "@t3tools/contracts/workstreams";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { excerpt } from "@t3tools/shared/workstreamThreadOverview";

const MAX_MESSAGE_CHARS = 1_000;
const MAX_TEXT_CHARS = 400;
const MAX_LINE_CHARS = 160;
const MAX_STEPS = 20;
const MAX_OPTIONS = 6;
const MAX_WAITS = 6;
const MAX_REQUESTS = 3;

/** The parts read here of a thread in the synced thread list. Machines may run any version. */
export interface UploadedShellThread {
  readonly status?: string;
  readonly activeRunId?: string | null;
  readonly activityRunStartedAt?: string | null;
  readonly latestRunRequestedAt?: string | null;
  readonly latestRunStartedAt?: string | null;
  readonly latestRunCompletedAt?: string | null;
  readonly lastError?: string | null;
  readonly usageLimitResetAt?: string | null;
  readonly limitRecovery?: { readonly resetAt?: string; readonly autoResume?: boolean } | null;
  readonly pendingRuntimeRequest?: {
    readonly id: string;
    readonly kind?: string;
    readonly createdAt?: string;
  } | null;
  readonly hasActionableProposedPlan?: boolean;
  readonly pendingBackgroundTasks?: ReadonlyArray<
    Pick<
      OrchestrationV2PendingBackgroundTask,
      "taskId" | "kind" | "description" | "command" | "awaited" | "needsUserAction"
    >
  >;
  readonly runningSubagentCount?: number;
  readonly modelSelection?: { readonly model?: string } | null;
}

/** The parts read here of what a machine uploads of one thread. */
export interface UploadedThread {
  readonly projection?: {
    readonly runs?: ReadonlyArray<{
      readonly id: string;
      readonly ordinal?: number;
      readonly userMessageId?: string;
    }>;
    readonly messages?: ReadonlyArray<{
      readonly id?: string;
      readonly runId?: string | null;
      readonly role?: string;
      readonly text?: string;
      readonly streaming?: boolean;
      readonly createdBy?: string;
      readonly senderThreadId?: string;
      readonly scheduledTaskId?: string;
      readonly notification?: unknown;
      readonly createdAt?: string;
      readonly updatedAt?: string;
    }>;
    readonly plans?: ReadonlyArray<{
      readonly kind?: string;
      readonly status?: string;
      readonly runId?: string | null;
      readonly reportedByRunId?: string;
      readonly steps?: ReadonlyArray<WorkstreamThreadTodo["steps"][number]>;
    }>;
    readonly turnItems?: ReadonlyArray<{
      readonly type?: string;
      readonly requestId?: string;
      readonly questions?: ReadonlyArray<{
        readonly question?: string;
        readonly options?: ReadonlyArray<{ readonly label?: string }>;
      }>;
      readonly prompt?: string;
      readonly reason?: string;
    }>;
    readonly checkpoints?: ReadonlyArray<{
      readonly runId?: string | null;
      readonly appRunOrdinal?: number | null;
      readonly files?: ReadonlyArray<{
        readonly additions?: number;
        readonly deletions?: number;
      }>;
      readonly filesTotal?: {
        readonly count: number;
        readonly additions: number;
        readonly deletions: number;
      };
    }>;
  };
}

/** What the synced thread list alone says. */
export interface ShellFacts extends Pick<
  WorkstreamThreadFacts,
  "state" | "since" | "waitingOn" | "limit" | "error" | "model" | "subagents"
> {
  readonly requestId: string | null;
}

/** What the thread's own upload adds. */
export interface SnapshotFacts extends Pick<
  WorkstreamThreadFacts,
  "todo" | "lastMessage" | "asked" | "changes"
> {
  /** The latest ones, answered or not. The thread list says which one is open. */
  readonly requests: ReadonlyArray<
    NonNullable<WorkstreamThreadFacts["request"]> & { readonly id: string }
  >;
}

const time = (iso: string | null | undefined): number | null => {
  const at = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(at) ? null : at;
};

/** Uploads do not always list the newest last. Of equally new ones, the last counts. */
function newest<A>(items: ReadonlyArray<A>, age: (item: A) => number | null): A | undefined {
  let found: A | undefined;
  let foundAge = -Infinity;
  for (const item of items) {
    const itemAge = age(item) ?? -Infinity;
    if (itemAge < foundAge) continue;
    found = item;
    foundAge = itemAge;
  }
  return found;
}

const ACTIVE = new Set(["preparing", "starting", "running", "waiting", "queued"]);

function stateOf(thread: UploadedShellThread): WorkstreamThreadState {
  const tasks = thread.pendingBackgroundTasks ?? [];
  if (thread.pendingRuntimeRequest) {
    return thread.pendingRuntimeRequest.kind === "user_input" ? "question" : "approval";
  }
  if (ACTIVE.has(thread.status ?? "")) return "working";
  if (thread.limitRecovery || thread.usageLimitResetAt) return "usage-limit";
  if (backgroundWorkNeedsUserAction(tasks)) return "needs-action";
  if (backgroundWorkHoldsCompletion(tasks)) return "waiting";
  if (thread.status === "failed") return "failed";
  if (thread.hasActionableProposedPlan) return "plan-ready";
  return thread.status === "interrupted" ? "stopped" : "idle";
}

export function shellFactsOf(thread: UploadedShellThread): ShellFacts {
  const state = stateOf(thread);
  const resetsAt = time(thread.limitRecovery?.resetAt ?? thread.usageLimitResetAt);
  return {
    state,
    since:
      state === "question" || state === "approval"
        ? time(thread.pendingRuntimeRequest?.createdAt)
        : state === "working"
          ? time(
              thread.activityRunStartedAt ??
                thread.latestRunStartedAt ??
                thread.latestRunRequestedAt,
            )
          : time(thread.latestRunCompletedAt),
    requestId: thread.pendingRuntimeRequest?.id ?? null,
    waitingOn: (thread.pendingBackgroundTasks ?? [])
      .flatMap((task) => {
        const text = task.description?.trim() || task.command?.trim();
        if (!text) return [];
        return [
          {
            kind: isPullRequestWatchTask(task)
              ? ("pull-request" as const)
              : task.kind === "subagent" || task.kind === "command"
                ? task.kind
                : ("other" as const),
            text: excerpt(text, MAX_LINE_CHARS),
            needsUser: task.needsUserAction === true,
          },
        ];
      })
      .slice(0, MAX_WAITS),
    limit:
      state === "usage-limit" && resetsAt !== null
        ? { resetsAt, resumes: thread.limitRecovery?.autoResume === true }
        : null,
    error:
      (state === "failed" || state === "usage-limit") && thread.lastError
        ? excerpt(thread.lastError, MAX_TEXT_CHARS)
        : null,
    model: thread.modelSelection?.model ?? null,
    subagents: thread.runningSubagentCount ?? 0,
  };
}

export function snapshotFactsOf({ projection = {} }: UploadedThread): SnapshotFacts {
  const { runs = [], messages = [], plans = [], turnItems = [], checkpoints = [] } = projection;

  const sentAt = ({ createdAt }: { readonly createdAt?: string }) => time(createdAt);
  const said = newest(
    messages.filter(
      ({ role, streaming, text }) => role === "assistant" && streaming !== true && text?.trim(),
    ),
    sentAt,
  );
  const asked = newest(
    messages.filter(
      (message) =>
        message.role === "user" &&
        message.createdBy === "user" &&
        message.senderThreadId === undefined &&
        message.scheduledTaskId === undefined &&
        message.notification === undefined &&
        message.text?.trim(),
    ),
    sentAt,
  );

  // A list from before the person's last message is about other work.
  const ordinals = new Map(runs.map(({ id, ordinal }) => [id, ordinal ?? 0]));
  const ordinalOf = (runId: string | null | undefined) =>
    (runId ? ordinals.get(runId) : undefined) ?? null;
  const askedRun =
    runs.find(({ userMessageId }) => asked?.id !== undefined && userMessageId === asked.id)?.id ??
    asked?.runId;
  const reportedIn = (plan: (typeof plans)[number]) =>
    ordinalOf(plan.reportedByRunId ?? plan.runId);
  const todo = newest(
    plans.filter(({ kind, status }) => kind === "todo_list" && status !== "superseded"),
    reportedIn,
  );
  const isOfThisWork = todo !== undefined && (reportedIn(todo) ?? -1) >= (ordinalOf(askedRun) ?? 0);
  const steps = isOfThisWork ? (todo.steps ?? []) : [];
  // A long list is shown around where the work is.
  const current = steps.findIndex(({ status }) => status !== "completed");
  const firstStep = Math.max(
    0,
    Math.min((current < 0 ? steps.length : current) - 3, steps.length - MAX_STEPS),
  );

  const changed = newest(
    checkpoints.filter(
      ({ runId, files, filesTotal }) => runId && (filesTotal?.count ?? files?.length ?? 0) > 0,
    ),
    ({ appRunOrdinal }) => appRunOrdinal ?? null,
  );
  const files = changed?.files ?? [];

  return {
    requests: turnItems
      .flatMap((item) => {
        if (!item.requestId) return [];
        if (item.type === "user_input_request") {
          const questions = item.questions ?? [];
          return [
            {
              id: item.requestId,
              text: excerpt(
                questions.flatMap(({ question }) => question ?? []).join("\n\n"),
                MAX_TEXT_CHARS,
              ),
              // Options of several questions in one row would not say which they answer.
              options: (questions.length === 1 ? (questions[0]?.options ?? []) : [])
                .flatMap(({ label }) => (label ? [excerpt(label, MAX_LINE_CHARS)] : []))
                .slice(0, MAX_OPTIONS),
            },
          ];
        }
        if (item.type !== "approval_request") return [];
        return [
          {
            id: item.requestId,
            text: excerpt(item.prompt?.trim() || item.reason || "", MAX_TEXT_CHARS),
            options: [],
          },
        ];
      })
      .slice(-MAX_REQUESTS),
    todo:
      steps.length === 0
        ? null
        : {
            done: steps.filter(({ status }) => status === "completed").length,
            total: steps.length,
            steps: steps.slice(firstStep, firstStep + MAX_STEPS).map(({ text, status }) => ({
              text: excerpt(text, MAX_LINE_CHARS),
              status,
            })),
          },
    lastMessage: said?.text
      ? {
          text: excerpt(said.text, MAX_MESSAGE_CHARS),
          at: time(said.updatedAt ?? said.createdAt) ?? 0,
        }
      : null,
    asked: asked?.text
      ? { text: excerpt(asked.text, MAX_TEXT_CHARS), at: time(asked.createdAt) ?? 0 }
      : null,
    changes:
      changed === undefined
        ? null
        : {
            files: changed.filesTotal?.count ?? files.length,
            additions:
              changed.filesTotal?.additions ??
              files.reduce((sum, { additions = 0 }) => sum + additions, 0),
            deletions:
              changed.filesTotal?.deletions ??
              files.reduce((sum, { deletions = 0 }) => sum + deletions, 0),
          },
  };
}

/** Both uploads together. Either can be missing, for a thread that is gone or not uploaded yet. */
export function threadFactsOf(
  shell: ShellFacts | null,
  snapshot: SnapshotFacts | null,
): WorkstreamThreadFacts | null {
  if (shell === null && snapshot === null) return null;
  const open = snapshot?.requests.find(({ id }) => id === shell?.requestId);
  return {
    state: shell?.state ?? "idle",
    since: shell?.since ?? null,
    request: open?.text ? { text: open.text, options: open.options } : null,
    waitingOn: shell?.waitingOn ?? [],
    limit: shell?.limit ?? null,
    error: shell?.error ?? null,
    todo: snapshot?.todo ?? null,
    lastMessage: snapshot?.lastMessage ?? null,
    asked: snapshot?.asked ?? null,
    changes: snapshot?.changes ?? null,
    model: shell?.model ?? null,
    subagents: shell?.subagents ?? 0,
  };
}
