import {
  CommandId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  buildUserQuestionFollowUpMessageId,
  deriveStableUserQuestionId,
  formatUserQuestionFollowUpMessage,
} from "@t3tools/shared/questionAnswers";
import {
  OrchestrationV2UserInputQuestion,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpAskUserQuestionEntry,
  OrchestratorMcpAskUserQuestionResult,
  OrchestratorMcpKeepQuestionOpenResult,
  OrchestratorMcpRecordQuestionAssumptionResult,
} from "@t3tools/contracts/orchestratorMcp";
import {
  USER_QUESTION_INACTIVE_NOTE,
  USER_QUESTION_OUTCOME_NOTE,
  UserQuestionAnswer,
  UserQuestionAssumption,
  UserQuestionError,
  UserQuestionId,
  UserQuestionRecord,
  UserQuestionStatus,
  type UserQuestionAcceptAssumptionInput,
  type UserQuestionAnswerInput,
  type UserQuestionAnswersRecord,
  type UserQuestionAnswerValue,
  type UserQuestionDismissInput,
  type UserQuestionReopenInput,
  type UserQuestionsListInput,
  type UserQuestionsListResult,
  type UserQuestionsStreamEvent,
} from "@t3tools/contracts/userQuestion";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ClientActivity from "../environment/ClientActivity.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

// Stay safely below MCP HTTP client timeouts (e.g. Antigravity aborts POST /mcp at 180 s).
const USER_QUESTION_INACTIVE_WAIT_MS = 150_000;
const USER_QUESTION_MAX_WAIT_MS = 60 * 60 * 1_000;
const USER_QUESTION_POLL_INTERVAL_MS = 500;
const USER_QUESTION_DEADLINE_SYNC_DEBOUNCE_MS = 5_000;
const USER_QUESTION_STEER_DELIVERY_WAIT_MS = 1_500;

const QuestionsJson = Schema.fromJsonString(Schema.Array(OrchestrationV2UserInputQuestion));
const AssumptionJson = Schema.fromJsonString(UserQuestionAssumption);
const AnswerJson = Schema.fromJsonString(UserQuestionAnswer);

const encodeQuestions = Schema.encodeEffect(QuestionsJson);
const encodeAssumption = Schema.encodeEffect(AssumptionJson);
const encodeAnswer = Schema.encodeEffect(AnswerJson);

const StoredRow = Schema.Struct({
  id: UserQuestionId,
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  threadTitle: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(RunId),
  nodeId: Schema.NullOr(NodeId),
  requestId: Schema.NullOr(RuntimeRequestId),
  status: UserQuestionStatus,
  questions: QuestionsJson,
  waitingReason: Schema.NullOr(Schema.String),
  assumption: Schema.NullOr(AssumptionJson),
  answer: Schema.NullOr(AnswerJson),
  acceptedAt: Schema.NullOr(Schema.String),
  dismissedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(StoredRow));

const toRecord = (
  row: typeof StoredRow.Type,
  inactiveAt: string | null = null,
): UserQuestionRecord => ({
  id: row.id,
  threadId: row.threadId,
  projectId: row.projectId,
  threadTitle: row.threadTitle,
  runId: row.runId,
  nodeId: row.nodeId,
  requestId: row.requestId,
  status: row.status,
  questions: row.questions,
  waitingReason: row.waitingReason,
  ...(inactiveAt === null ? {} : { inactiveAt }),
  assumption: row.assumption,
  answer: row.answer,
  acceptedAt: row.acceptedAt,
  dismissedAt: row.dismissedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const stablePart = (value: string) =>
  value.replace(/[^a-zA-Z0-9:_-]+/g, "_").slice(0, 64) || "item";

const isOpenPromptStatus = (status: UserQuestionStatus): boolean =>
  status === "pending" || status === "unanswered" || status === "awaiting_user";

function normalizeAskQuestions(
  entries: ReadonlyArray<OrchestratorMcpAskUserQuestionEntry>,
): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  const seen = new Set<string>();
  return entries.map((entry, index) => {
    const baseId = (entry.id ?? entry.header).trim() || `question-${index + 1}`;
    let id = baseId;
    let suffix = 2;
    while (seen.has(id)) {
      id = `${baseId}-${suffix++}`;
    }
    seen.add(id);
    const body = entry.body?.trim();
    return {
      id,
      header: entry.header.trim(),
      question: entry.question.trim(),
      ...(body ? { body } : {}),
      options: entry.options.map((option) => ({
        label: option.label.trim(),
        description: option.description.trim() || option.label.trim(),
        ...(option.preview !== undefined && option.preview.trim().length > 0
          ? { preview: option.preview }
          : {}),
        ...(option.recommended === true ? { recommended: true } : {}),
      })),
      multiSelect: entry.multiSelect === true,
      allowCustomAnswer: true,
    };
  });
}

function normalizeAnswerRecord(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  raw: Record<string, unknown>,
): UserQuestionAnswersRecord {
  const result: Record<string, UserQuestionAnswerValue> = {};
  const byKey = new Map<string, string>();
  for (const question of questions) {
    byKey.set(question.id, question.id);
    byKey.set(question.id.toLowerCase(), question.id);
    byKey.set(question.header.toLowerCase(), question.id);
    byKey.set(question.question.toLowerCase(), question.id);
  }
  for (const [key, value] of Object.entries(raw)) {
    const canonical = byKey.get(key) ?? byKey.get(key.trim().toLowerCase()) ?? key;
    if (typeof value === "string") {
      result[canonical] = value;
    } else if (Array.isArray(value)) {
      result[canonical] = value.filter((item): item is string => typeof item === "string");
    } else if (
      typeof value === "object" &&
      value !== null &&
      Array.isArray(Reflect.get(value, "answers"))
    ) {
      const list = (Reflect.get(value, "answers") as ReadonlyArray<unknown>).filter(
        (item): item is string => typeof item === "string",
      );
      result[canonical] = list.length === 1 ? (list[0] ?? "") : list;
    }
  }
  return result;
}

function formatQuestionFollowUpMessage(
  record: UserQuestionRecord,
  answers: UserQuestionAnswersRecord,
  options: {
    readonly overturnedAssumption: boolean;
    readonly previousAnswers: UserQuestionAnswersRecord | null;
  },
): string {
  return formatUserQuestionFollowUpMessage({
    questions: record.questions,
    answers,
    previousAnswers: options.previousAnswers,
    assumption: record.assumption,
    overturnedAssumption: options.overturnedAssumption,
  });
}

export class UserQuestions extends Context.Service<
  UserQuestions,
  {
    readonly list: (
      input?: UserQuestionsListInput,
    ) => Effect.Effect<UserQuestionsListResult, UserQuestionError>;
    readonly subscribe: () => Stream.Stream<UserQuestionsStreamEvent, UserQuestionError>;
    readonly askAndWait: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId | null;
      readonly runId: RunId;
      readonly nodeId: NodeId;
      readonly requestKey: string;
      readonly questions: ReadonlyArray<OrchestratorMcpAskUserQuestionEntry>;
      readonly waitInactiveMs?: number | undefined;
      readonly maxWaitMs?: number | undefined;
    }) => Effect.Effect<OrchestratorMcpAskUserQuestionResult, UserQuestionError>;
    readonly recordAssumption: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId | null;
      readonly runId: RunId | null;
      readonly nodeId: NodeId | null;
      readonly questionId?: UserQuestionId | undefined;
      readonly questions?: ReadonlyArray<OrchestratorMcpAskUserQuestionEntry> | undefined;
      readonly selections: UserQuestionAnswersRecord;
      readonly reasoning: string;
    }) => Effect.Effect<OrchestratorMcpRecordQuestionAssumptionResult, UserQuestionError>;
    readonly keepQuestionOpen: (input: {
      readonly threadId: ThreadId;
      readonly questionId: UserQuestionId;
      readonly reason?: string | undefined;
    }) => Effect.Effect<OrchestratorMcpKeepQuestionOpenResult, UserQuestionError>;
    readonly answer: (
      input: UserQuestionAnswerInput,
    ) => Effect.Effect<UserQuestionRecord, UserQuestionError>;
    readonly acceptAssumption: (
      input: UserQuestionAcceptAssumptionInput,
    ) => Effect.Effect<UserQuestionRecord, UserQuestionError>;
    readonly dismiss: (
      input: UserQuestionDismissInput,
    ) => Effect.Effect<UserQuestionRecord, UserQuestionError>;
    readonly reopen: (
      input: UserQuestionReopenInput,
    ) => Effect.Effect<UserQuestionRecord, UserQuestionError>;
  }
>()("t3/questions/UserQuestions") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const clientActivity = yield* ClientActivity.ClientActivity;
  const orchestratorOption = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const updates = yield* PubSub.unbounded<UserQuestionsStreamEvent>();
  const activeDeadlines = new Map<UserQuestionId, string>();
  const nextUuid = () => random.uuidV4().pipe(Effect.orDie);
  const nextUserQuestionId = () =>
    random.randomBytes(12).pipe(
      Effect.map((bytes) => UserQuestionId.make(`uq_${Buffer.from(bytes).toString("base64url")}`)),
      Effect.orDie,
    );
  const rowToRecord = (row: typeof StoredRow.Type) =>
    toRecord(row, activeDeadlines.get(row.id) ?? null);

  const storageError = (cause: unknown) =>
    new UserQuestionError({ reason: "storage_failed", cause });

  const loadById = Effect.fn("UserQuestions.loadById")(function* (questionId: UserQuestionId) {
    const rows = yield* sql`
      SELECT
        q.id AS "id",
        q.thread_id AS "threadId",
        q.project_id AS "projectId",
        json_extract(t.payload_json, '$.title') AS "threadTitle",
        q.run_id AS "runId",
        q.node_id AS "nodeId",
        q.request_id AS "requestId",
        q.status AS "status",
        q.questions_json AS "questions",
        q.waiting_reason AS "waitingReason",
        q.assumption_json AS "assumption",
        q.answer_json AS "answer",
        q.accepted_at AS "acceptedAt",
        q.dismissed_at AS "dismissedAt",
        q.created_at AS "createdAt",
        q.updated_at AS "updatedAt"
      FROM user_questions q
      LEFT JOIN orchestration_v2_projection_threads t
        ON t.thread_id = q.thread_id
      WHERE q.id = ${questionId}
    `.pipe(Effect.flatMap(decodeRows), Effect.mapError(storageError));
    const row = rows[0];
    return row === undefined ? undefined : rowToRecord(row);
  });

  const loadByRequestId = Effect.fn("UserQuestions.loadByRequestId")(function* (
    requestId: RuntimeRequestId,
  ) {
    const rows = yield* sql`
      SELECT
        q.id AS "id",
        q.thread_id AS "threadId",
        q.project_id AS "projectId",
        json_extract(t.payload_json, '$.title') AS "threadTitle",
        q.run_id AS "runId",
        q.node_id AS "nodeId",
        q.request_id AS "requestId",
        q.status AS "status",
        q.questions_json AS "questions",
        q.waiting_reason AS "waitingReason",
        q.assumption_json AS "assumption",
        q.answer_json AS "answer",
        q.accepted_at AS "acceptedAt",
        q.dismissed_at AS "dismissedAt",
        q.created_at AS "createdAt",
        q.updated_at AS "updatedAt"
      FROM user_questions q
      LEFT JOIN orchestration_v2_projection_threads t
        ON t.thread_id = q.thread_id
      WHERE q.request_id = ${requestId}
      LIMIT 1
    `.pipe(Effect.flatMap(decodeRows), Effect.mapError(storageError));
    const row = rows[0];
    return row === undefined ? undefined : rowToRecord(row);
  });

  const list: UserQuestions["Service"]["list"] = Effect.fn("UserQuestions.list")(function* (
    input = {},
  ) {
    const includeResolved = input.includeResolved ?? true;
    const rows = yield* (
      input.threadId !== undefined
        ? includeResolved
          ? sql`
              SELECT
                q.id AS "id",
                q.thread_id AS "threadId",
                q.project_id AS "projectId",
                json_extract(t.payload_json, '$.title') AS "threadTitle",
                q.run_id AS "runId",
                q.node_id AS "nodeId",
                q.request_id AS "requestId",
                q.status AS "status",
                q.questions_json AS "questions",
                q.waiting_reason AS "waitingReason",
                q.assumption_json AS "assumption",
                q.answer_json AS "answer",
                q.accepted_at AS "acceptedAt",
                q.dismissed_at AS "dismissedAt",
                q.created_at AS "createdAt",
                q.updated_at AS "updatedAt"
              FROM user_questions q
              LEFT JOIN orchestration_v2_projection_threads t
                ON t.thread_id = q.thread_id
              WHERE q.thread_id = ${input.threadId}
                AND (t.deleted_at IS NULL)
              ORDER BY
                CASE q.status
                  WHEN 'pending' THEN 0
                  WHEN 'awaiting_user' THEN 1
                  WHEN 'unanswered' THEN 2
                  WHEN 'assumed' THEN 3
                  ELSE 4
                END ASC,
                q.updated_at DESC
            `
          : sql`
              SELECT
                q.id AS "id",
                q.thread_id AS "threadId",
                q.project_id AS "projectId",
                json_extract(t.payload_json, '$.title') AS "threadTitle",
                q.run_id AS "runId",
                q.node_id AS "nodeId",
                q.request_id AS "requestId",
                q.status AS "status",
                q.questions_json AS "questions",
                q.waiting_reason AS "waitingReason",
                q.assumption_json AS "assumption",
                q.answer_json AS "answer",
                q.accepted_at AS "acceptedAt",
                q.dismissed_at AS "dismissedAt",
                q.created_at AS "createdAt",
                q.updated_at AS "updatedAt"
              FROM user_questions q
              LEFT JOIN orchestration_v2_projection_threads t
                ON t.thread_id = q.thread_id
              WHERE q.thread_id = ${input.threadId}
                AND q.status IN ('pending', 'awaiting_user', 'unanswered', 'assumed')
                AND (t.deleted_at IS NULL)
              ORDER BY
                CASE q.status
                  WHEN 'pending' THEN 0
                  WHEN 'awaiting_user' THEN 1
                  WHEN 'unanswered' THEN 2
                  WHEN 'assumed' THEN 3
                  ELSE 4
                END ASC,
                q.updated_at DESC
            `
        : includeResolved
          ? sql`
              SELECT
                q.id AS "id",
                q.thread_id AS "threadId",
                q.project_id AS "projectId",
                json_extract(t.payload_json, '$.title') AS "threadTitle",
                q.run_id AS "runId",
                q.node_id AS "nodeId",
                q.request_id AS "requestId",
                q.status AS "status",
                q.questions_json AS "questions",
                q.waiting_reason AS "waitingReason",
                q.assumption_json AS "assumption",
                q.answer_json AS "answer",
                q.accepted_at AS "acceptedAt",
                q.dismissed_at AS "dismissedAt",
                q.created_at AS "createdAt",
                q.updated_at AS "updatedAt"
              FROM user_questions q
              LEFT JOIN orchestration_v2_projection_threads t
                ON t.thread_id = q.thread_id
              WHERE (t.deleted_at IS NULL)
              ORDER BY
                CASE q.status
                  WHEN 'pending' THEN 0
                  WHEN 'awaiting_user' THEN 1
                  WHEN 'unanswered' THEN 2
                  WHEN 'assumed' THEN 3
                  ELSE 4
                END ASC,
                q.updated_at DESC
              LIMIT 200
            `
          : sql`
              SELECT
                q.id AS "id",
                q.thread_id AS "threadId",
                q.project_id AS "projectId",
                json_extract(t.payload_json, '$.title') AS "threadTitle",
                q.run_id AS "runId",
                q.node_id AS "nodeId",
                q.request_id AS "requestId",
                q.status AS "status",
                q.questions_json AS "questions",
                q.waiting_reason AS "waitingReason",
                q.assumption_json AS "assumption",
                q.answer_json AS "answer",
                q.accepted_at AS "acceptedAt",
                q.dismissed_at AS "dismissedAt",
                q.created_at AS "createdAt",
                q.updated_at AS "updatedAt"
              FROM user_questions q
              LEFT JOIN orchestration_v2_projection_threads t
                ON t.thread_id = q.thread_id
              WHERE q.status IN ('pending', 'awaiting_user', 'unanswered', 'assumed')
                AND (t.deleted_at IS NULL)
              ORDER BY
                CASE q.status
                  WHEN 'pending' THEN 0
                  WHEN 'awaiting_user' THEN 1
                  WHEN 'unanswered' THEN 2
                  WHEN 'assumed' THEN 3
                  ELSE 4
                END ASC,
                q.updated_at DESC
              LIMIT 200
            `
    ).pipe(Effect.flatMap(decodeRows), Effect.mapError(storageError));
    return { questions: rows.map(rowToRecord) };
  });

  const publishUpsert = (questionId: UserQuestionId) =>
    loadById(questionId).pipe(
      Effect.tap((record) =>
        record === undefined
          ? Effect.void
          : PubSub.publish(updates, { type: "upsert", question: record }),
      ),
    );

  // Sync deferred / open composer answers or dismissals back into `user_questions` + sidebar.
  const syncFromRuntimeRequestEvent = Effect.fnUntraced(function* (
    event: OrchestrationV2DomainEvent,
  ) {
    if (event.type !== "runtime-request.updated") return;
    const request = event.payload;
    if (request.kind !== "user_input" || request.status === "pending") return;
    const record = yield* loadByRequestId(request.id).pipe(Effect.orElseSucceed(() => undefined));
    if (record === undefined || !isOpenPromptStatus(record.status)) return;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    if (
      request.status === "resolved" &&
      request.decision !== "cancel" &&
      request.decision !== "decline" &&
      request.answers !== undefined
    ) {
      const normalizedAnswers = normalizeAnswerRecord(
        record.questions,
        request.answers as Record<string, unknown>,
      );
      const answerPayload: UserQuestionAnswer = {
        answers: normalizedAnswers,
        answeredAt: nowIso,
      };
      const answerJson = yield* encodeAnswer(answerPayload).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (answerJson === undefined) return;
      yield* sql`
        UPDATE user_questions
        SET status = 'answered', answer_json = ${answerJson}, waiting_reason = NULL, accepted_at = NULL, dismissed_at = NULL, updated_at = ${nowIso}
        WHERE id = ${record.id} AND status IN ('pending', 'unanswered', 'awaiting_user')
      `.pipe(Effect.ignore);
      yield* publishUpsert(record.id).pipe(Effect.ignore);
      return;
    }
    if (
      request.decision === "cancel" ||
      request.decision === "decline" ||
      request.status === "cancelled"
    ) {
      // Do not overwrite an `unanswered` / `awaiting_user` row unless the user dismissed it;
      // internal closes from `recordAssumption` already moved status to `assumed`.
      yield* sql`
        UPDATE user_questions
        SET status = 'dismissed', dismissed_at = ${nowIso}, updated_at = ${nowIso}
        WHERE id = ${record.id} AND status IN ('pending', 'unanswered', 'awaiting_user')
      `.pipe(Effect.ignore);
      yield* publishUpsert(record.id).pipe(Effect.ignore);
    }
  });

  if (Option.isSome(orchestratorOption)) {
    yield* Stream.runForEach(
      orchestratorOption.value.streamReactorEvents("lifecycle"),
      syncFromRuntimeRequestEvent,
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("user questions runtime-request sync stream failed", { cause }),
      ),
      Effect.forkScoped,
    );
  }

  const subscribe: UserQuestions["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const snapshot = yield* list({ includeResolved: true });
        return Stream.concat(
          Stream.succeed<UserQuestionsStreamEvent>({
            type: "snapshot",
            questions: snapshot.questions,
          }),
          Stream.fromPubSub(updates),
        );
      }),
    );

  const dispatchQuestionCard = (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly nodeId: NodeId;
    readonly requestId: RuntimeRequestId;
    readonly turnItemId: TurnItemId;
    readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
    readonly action: "open" | "defer" | "close";
    readonly inactiveAt?: DateTime.Utc | undefined;
  }) =>
    nextUuid().pipe(
      Effect.flatMap((suffix) =>
        threadManagement.dispatch({
          type: "user_question.record",
          commandId: CommandId.make(
            `cmd:user-question:${input.action}:${stablePart(input.requestId)}:${suffix.slice(0, 8)}`,
          ),
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.nodeId,
          requestId: input.requestId,
          turnItemId: input.turnItemId,
          questions: input.questions,
          action: input.action,
          ...(input.inactiveAt === undefined ? {} : { inactiveAt: input.inactiveAt }),
        }),
      ),
      Effect.mapError((cause) => new UserQuestionError({ reason: "dispatch_failed", cause })),
    );

  const askAndWait: UserQuestions["Service"]["askAndWait"] = Effect.fn("UserQuestions.askAndWait")(
    function* (input) {
      const normalizedQuestions = normalizeAskQuestions(input.questions);
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const askedAtMs = yield* Clock.currentTimeMillis;
      const waitInactiveMs = input.waitInactiveMs ?? USER_QUESTION_INACTIVE_WAIT_MS;
      const maxWaitMs = Math.max(input.maxWaitMs ?? USER_QUESTION_MAX_WAIT_MS, waitInactiveMs);
      let deadlineMs = Math.min(askedAtMs + waitInactiveMs, askedAtMs + maxWaitMs);
      let publishedDeadlineMs = deadlineMs;
      let lastObservedActivityAt = yield* clientActivity.lastActivityAt;

      const stableKey = `${stablePart(input.threadId)}:${stablePart(input.runId)}:${stablePart(input.requestKey)}`;
      const requestId = RuntimeRequestId.make(`req:user-question:${stableKey}`);
      const existingByRequest = yield* loadByRequestId(requestId);
      const questionId = existingByRequest?.id ?? deriveStableUserQuestionId(stableKey);
      const turnItemId = TurnItemId.make(`turn-item:user-question:${stableKey}`);
      const initialInactiveAt = DateTime.makeUnsafe(deadlineMs);

      const questionsJson = yield* encodeQuestions(normalizedQuestions).pipe(
        Effect.mapError(storageError),
      );

      activeDeadlines.set(questionId, DateTime.formatIso(initialInactiveAt));
      yield* sql`
        INSERT INTO user_questions (
          id, thread_id, project_id, run_id, node_id, request_id,
          status, questions_json, waiting_reason, assumption_json, answer_json,
          accepted_at, dismissed_at, created_at, updated_at
        )
        VALUES (
          ${questionId}, ${input.threadId}, ${input.projectId}, ${input.runId}, ${input.nodeId}, ${requestId},
          'pending', ${questionsJson}, NULL, NULL, NULL,
          NULL, NULL, ${nowIso}, ${nowIso}
        )
        ON CONFLICT(id) DO UPDATE SET
          status = CASE WHEN user_questions.status = 'pending' THEN 'pending' ELSE user_questions.status END,
          updated_at = ${nowIso}
      `.pipe(Effect.mapError(storageError));
      yield* publishUpsert(questionId);

      const deferLiveCard = dispatchQuestionCard({
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.nodeId,
        requestId,
        turnItemId,
        questions: normalizedQuestions,
        action: "defer",
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not defer a user question card to message mode", {
            error: error.message,
          }),
        ),
      );

      const closeLiveCard = dispatchQuestionCard({
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.nodeId,
        requestId,
        turnItemId,
        questions: normalizedQuestions,
        action: "close",
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not close a user question card", { error: error.message }),
        ),
      );

      const outcome = yield* Effect.acquireUseRelease(
        dispatchQuestionCard({
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.nodeId,
          requestId,
          turnItemId,
          questions: normalizedQuestions,
          action: "open",
          inactiveAt: initialInactiveAt,
        }),
        () =>
          Effect.gen(function* () {
            while (true) {
              const projection = yield* threadManagement
                .getThreadRecords(input.threadId, ["runs", "runtimeRequests", "turnItems"], {
                  runIds: [input.runId],
                  turnItemTypes: ["user_input_request"],
                  messageRoles: [],
                })
                .pipe(Effect.mapError(storageError));

              const runtimeRequest = projection.runtimeRequests.find(
                (candidate) => candidate.id === requestId,
              );
              const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
              const currentRun = projection.runs.find((candidate) => candidate.id === input.runId);

              // Check if resolved via composer card or sidebar.
              if (runtimeRequest !== undefined && runtimeRequest.status !== "pending") {
                if (
                  runtimeRequest.decision === "cancel" ||
                  runtimeRequest.decision === "decline" ||
                  runtimeRequest.status === "cancelled"
                ) {
                  return { kind: "dismissed" as const };
                }
                const rawAnswers =
                  runtimeRequest.answers ??
                  (item?.type === "user_input_request" ? item.questionAnswer?.answers : undefined);
                if (rawAnswers !== undefined) {
                  const normalizedAnswers = normalizeAnswerRecord(
                    normalizedQuestions,
                    rawAnswers as Record<string, unknown>,
                  );
                  return { kind: "answered" as const, answers: normalizedAnswers };
                }
                return { kind: "dismissed" as const };
              }

              // Check if the user answered/dismissed directly in SQLite before projection caught up.
              const stored = yield* loadById(questionId);
              if (stored !== undefined && stored.status === "answered" && stored.answer !== null) {
                return { kind: "answered" as const, answers: stored.answer.answers };
              }
              if (stored !== undefined && stored.status === "dismissed") {
                return { kind: "dismissed" as const };
              }

              // Check if run ended or was steered away.
              if (
                currentRun === undefined ||
                ThreadManagementService.isTerminalRunStatus(currentRun.status)
              ) {
                return { kind: "cancelled" as const };
              }
              if (currentRun.rootNodeId !== input.nodeId) {
                return { kind: "cancelled_in_run" as const };
              }

              // Reset the countdown whenever fresh user presence is detected; cap at maxWaitMs.
              const nowMs = yield* Clock.currentTimeMillis;
              const currentActivityAt = yield* clientActivity.lastActivityAt;
              if (
                currentActivityAt !== null &&
                currentActivityAt > askedAtMs &&
                (lastObservedActivityAt === null || currentActivityAt > lastObservedActivityAt)
              ) {
                lastObservedActivityAt = currentActivityAt;
                const nextDeadlineMs = Math.min(
                  currentActivityAt + waitInactiveMs,
                  askedAtMs + maxWaitMs,
                );
                if (nextDeadlineMs > deadlineMs) {
                  deadlineMs = nextDeadlineMs;
                  if (deadlineMs - publishedDeadlineMs >= USER_QUESTION_DEADLINE_SYNC_DEBOUNCE_MS) {
                    publishedDeadlineMs = deadlineMs;
                    const nextInactiveAt = DateTime.makeUnsafe(deadlineMs);
                    activeDeadlines.set(questionId, DateTime.formatIso(nextInactiveAt));
                    yield* dispatchQuestionCard({
                      threadId: input.threadId,
                      runId: input.runId,
                      nodeId: input.nodeId,
                      requestId,
                      turnItemId,
                      questions: normalizedQuestions,
                      action: "open",
                      inactiveAt: nextInactiveAt,
                    }).pipe(Effect.ignore);
                    yield* publishUpsert(questionId).pipe(Effect.ignore);
                  }
                }
              }
              if (nowMs >= deadlineMs) {
                return { kind: "user_inactive" as const };
              }

              yield* Effect.sleep(Duration.millis(USER_QUESTION_POLL_INTERVAL_MS));
            }
          }),
        (_, exit) => {
          activeDeadlines.delete(questionId);
          if (Exit.isSuccess(exit)) {
            if (exit.value.kind === "answered" || exit.value.kind === "dismissed") {
              return Effect.void;
            }
            if (exit.value.kind === "user_inactive") {
              // Keep the question open in message mode so the agent can choose to keep waiting
              // for a real user answer, or call `record_question_assumption` to close it and proceed.
              return deferLiveCard;
            }
            return closeLiveCard;
          }
          // If the MCP HTTP call was aborted while the run is still active (e.g. client timeout),
          // defer the prompt to message mode instead of discarding it.
          return Effect.gen(function* () {
            const projection = yield* threadManagement
              .getThreadRecords(input.threadId, ["runs"], {
                runIds: [input.runId],
                turnItemTypes: [],
                messageRoles: [],
              })
              .pipe(Effect.orElseSucceed(() => undefined));
            const currentRun = projection?.runs.find((candidate) => candidate.id === input.runId);
            const runStillActive =
              currentRun !== undefined &&
              !ThreadManagementService.isTerminalRunStatus(currentRun.status) &&
              currentRun.rootNodeId === input.nodeId;
            const now = DateTime.formatIso(yield* DateTime.now);
            if (runStillActive) {
              yield* deferLiveCard;
              yield* sql`
                UPDATE user_questions
                SET status = 'unanswered', updated_at = ${now}
                WHERE id = ${questionId} AND status = 'pending'
              `.pipe(Effect.ignore);
              yield* publishUpsert(questionId).pipe(Effect.ignore);
              return;
            }
            yield* closeLiveCard;
            yield* sql`
              UPDATE user_questions
              SET status = 'dismissed', dismissed_at = ${now}, updated_at = ${now}
              WHERE id = ${questionId} AND status = 'pending'
            `.pipe(Effect.ignore);
            yield* publishUpsert(questionId).pipe(Effect.ignore);
          });
        },
      );

      const finishedIso = DateTime.formatIso(yield* DateTime.now);
      if (outcome.kind === "answered") {
        const answerPayload: UserQuestionAnswer = {
          answers: outcome.answers,
          answeredAt: finishedIso,
        };
        const answerJson = yield* encodeAnswer(answerPayload).pipe(Effect.mapError(storageError));
        yield* sql`
          UPDATE user_questions
          SET status = 'answered', answer_json = ${answerJson}, waiting_reason = NULL, updated_at = ${finishedIso}
          WHERE id = ${questionId} AND status IN ('pending', 'unanswered', 'awaiting_user')
        `.pipe(Effect.mapError(storageError));
        yield* publishUpsert(questionId);
        return {
          status: "answered" as const,
          questionId,
          answers: outcome.answers,
        };
      }

      if (outcome.kind === "user_inactive") {
        yield* sql`
          UPDATE user_questions
          SET status = 'unanswered', updated_at = ${finishedIso}
          WHERE id = ${questionId} AND status = 'pending'
        `.pipe(Effect.mapError(storageError));
        yield* publishUpsert(questionId);
        return {
          status: "user_inactive" as const,
          questionId,
          note: USER_QUESTION_INACTIVE_NOTE,
        };
      }

      if (outcome.kind === "cancelled_in_run") {
        yield* threadManagement
          .awaitActiveSteerDelivery(input.threadId)
          .pipe(Effect.timeoutOption(Duration.millis(USER_QUESTION_STEER_DELIVERY_WAIT_MS)));
      }

      if (outcome.kind === "dismissed") {
        yield* sql`
          UPDATE user_questions
          SET status = 'dismissed', dismissed_at = ${finishedIso}, updated_at = ${finishedIso}
          WHERE id = ${questionId} AND status = 'pending'
        `.pipe(Effect.mapError(storageError));
        yield* publishUpsert(questionId);
        return {
          status: "dismissed" as const,
          questionId,
          note: USER_QUESTION_OUTCOME_NOTE.dismissed,
        };
      }

      yield* sql`
        UPDATE user_questions
        SET status = 'dismissed', dismissed_at = ${finishedIso}, updated_at = ${finishedIso}
        WHERE id = ${questionId} AND status = 'pending'
      `.pipe(Effect.mapError(storageError));
      yield* publishUpsert(questionId);
      return {
        status: "cancelled" as const,
        questionId,
        note: USER_QUESTION_OUTCOME_NOTE.cancelled,
      };
    },
  );

  const recordAssumption: UserQuestions["Service"]["recordAssumption"] = Effect.fn(
    "UserQuestions.recordAssumption",
  )(function* (input) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    let questionId = input.questionId;
    let questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
    let existingRecord: UserQuestionRecord | undefined;

    if (questionId !== undefined) {
      existingRecord = yield* loadById(questionId);
      if (existingRecord === undefined || existingRecord.threadId !== input.threadId) {
        return yield* new UserQuestionError({ reason: "not_found" });
      }
      questions = existingRecord.questions;
    } else {
      if (input.questions === undefined || input.questions.length === 0) {
        return yield* new UserQuestionError({ reason: "invalid_answers" });
      }
      questions = normalizeAskQuestions(input.questions);
      questionId = yield* nextUserQuestionId();
    }

    const normalizedSelections = normalizeAnswerRecord(questions, input.selections);
    const assumption: UserQuestionAssumption = {
      selections: normalizedSelections,
      reasoning: input.reasoning.trim(),
      recordedAt: nowIso,
    };
    const assumptionJson = yield* encodeAssumption(assumption).pipe(Effect.mapError(storageError));

    if (existingRecord !== undefined) {
      // Update SQLite first so the runtime-request close event does not mark this row dismissed.
      yield* sql`
        UPDATE user_questions
        SET status = 'assumed', waiting_reason = NULL, assumption_json = ${assumptionJson}, updated_at = ${nowIso}
        WHERE id = ${questionId}
      `.pipe(Effect.mapError(storageError));
      if (
        isOpenPromptStatus(existingRecord.status) &&
        existingRecord.requestId !== null &&
        existingRecord.runId !== null &&
        existingRecord.nodeId !== null
      ) {
        yield* dispatchQuestionCard({
          threadId: existingRecord.threadId,
          runId: existingRecord.runId,
          nodeId: existingRecord.nodeId,
          requestId: existingRecord.requestId,
          turnItemId: TurnItemId.make(
            `turn-item:user-question:${existingRecord.requestId.replace(/^req:user-question:/, "")}`,
          ),
          questions,
          action: "close",
        }).pipe(Effect.ignore);
      }
    } else {
      const questionsJson = yield* encodeQuestions(questions).pipe(Effect.mapError(storageError));
      yield* sql`
        INSERT INTO user_questions (
          id, thread_id, project_id, run_id, node_id, request_id,
          status, questions_json, waiting_reason, assumption_json, answer_json,
          accepted_at, dismissed_at, created_at, updated_at
        )
        VALUES (
          ${questionId}, ${input.threadId}, ${input.projectId}, ${input.runId}, ${input.nodeId}, NULL,
          'assumed', ${questionsJson}, NULL, ${assumptionJson}, NULL,
          NULL, NULL, ${nowIso}, ${nowIso}
        )
      `.pipe(Effect.mapError(storageError));
    }

    yield* publishUpsert(questionId);
    return {
      status: "recorded" as const,
      questionId,
      note: "Recorded your assumption on this thread and surfaced it in the sidebar. Continue working; if the user later overrides it, you will receive a message in this thread.",
    };
  });

  const keepQuestionOpen: UserQuestions["Service"]["keepQuestionOpen"] = Effect.fn(
    "UserQuestions.keepQuestionOpen",
  )(function* (input) {
    const existingRecord = yield* loadById(input.questionId);
    if (existingRecord === undefined || existingRecord.threadId !== input.threadId) {
      return yield* new UserQuestionError({ reason: "not_found" });
    }
    if (!isOpenPromptStatus(existingRecord.status)) {
      return yield* new UserQuestionError({ reason: "invalid_state" });
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const waitingReason = input.reason?.trim() || null;

    if (
      existingRecord.requestId !== null &&
      existingRecord.runId !== null &&
      existingRecord.nodeId !== null
    ) {
      yield* dispatchQuestionCard({
        threadId: existingRecord.threadId,
        runId: existingRecord.runId,
        nodeId: existingRecord.nodeId,
        requestId: existingRecord.requestId,
        turnItemId: TurnItemId.make(
          `turn-item:user-question:${existingRecord.requestId.replace(/^req:user-question:/, "")}`,
        ),
        questions: existingRecord.questions,
        action: "defer",
      }).pipe(Effect.ignore);
    }

    yield* sql`
      UPDATE user_questions
      SET status = 'awaiting_user', waiting_reason = ${waitingReason}, updated_at = ${nowIso}
      WHERE id = ${existingRecord.id}
    `.pipe(Effect.mapError(storageError));

    yield* publishUpsert(existingRecord.id);
    return {
      status: "waiting" as const,
      questionId: existingRecord.id,
      note: "The question remains open in this thread and the sidebar. End your turn now; the user's answer will arrive as a message in this thread when they respond.",
    };
  });

  const answer: UserQuestions["Service"]["answer"] = Effect.fn("UserQuestions.answer")(
    function* (input) {
      const record = yield* loadById(input.questionId);
      if (record === undefined) {
        return yield* new UserQuestionError({ reason: "not_found" });
      }
      const normalizedAnswers = normalizeAnswerRecord(record.questions, input.answers);
      const previousAnswers = record.answer?.answers ?? null;
      const allQuestionsValid = record.questions.every((question) => {
        const value = normalizedAnswers[question.id];
        if (typeof value === "string") {
          return (
            value.trim().length > 0 ||
            question.options.some((option) => option.value === value) ||
            question.required === false ||
            (value === "" && previousAnswers?.[question.id] === "")
          );
        }
        if (Array.isArray(value)) {
          const nonEmptyCount = value.filter((item) => item.trim().length > 0).length;
          if (nonEmptyCount > 0) return true;
          return question.multiSelect === true && question.required !== true;
        }
        return question.required === false;
      });
      const hasAnyAnswer = record.questions.some((question) => {
        const value = normalizedAnswers[question.id];
        if (typeof value === "string") {
          return (
            value.trim().length > 0 ||
            question.options.some((option) => option.value === value) ||
            (value === "" && previousAnswers?.[question.id] === "")
          );
        }
        if (Array.isArray(value)) {
          return value.length > 0 || (question.multiSelect === true && question.required !== true);
        }
        return false;
      });
      if (!allQuestionsValid || !hasAnyAnswer) {
        return yield* new UserQuestionError({ reason: "invalid_answers" });
      }

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const overturnedAssumption = record.status === "assumed" || record.assumption !== null;
      const threadRecords = yield* threadManagement
        .getThreadRecords(record.threadId, ["runs", "runtimeRequests"], {
          messageRoles: [],
          turnItemTypes: [],
        })
        .pipe(Effect.orElseSucceed(() => ({ runs: [], runtimeRequests: [] })));
      const hasOpenComposerCard =
        isOpenPromptStatus(record.status) &&
        record.requestId !== null &&
        threadRecords.runtimeRequests.some(
          (request) => request.id === record.requestId && request.status === "pending",
        );

      const answerPayload: UserQuestionAnswer = {
        answers: normalizedAnswers,
        answeredAt: nowIso,
        ...(overturnedAssumption ? { overturnedAssumption: true } : {}),
      };
      const answerJson = yield* encodeAnswer(answerPayload).pipe(Effect.mapError(storageError));

      // Update SQLite before dispatching so live `askAndWait` and the reactor see the final answer.
      yield* sql`
        UPDATE user_questions
        SET status = 'answered', answer_json = ${answerJson}, waiting_reason = NULL, accepted_at = NULL, dismissed_at = NULL, updated_at = ${nowIso}
        WHERE id = ${record.id}
      `.pipe(Effect.mapError(storageError));

      if (hasOpenComposerCard && record.requestId !== null) {
        // For `pending` (live), this resolves the live wait directly.
        // For `unanswered` / `awaiting_user` (message mode), Orchestrator also dispatches the reply message.
        yield* threadManagement
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make(`cmd:user-question-answer:${yield* nextUuid()}`),
            threadId: record.threadId,
            requestId: record.requestId,
            answers: normalizedAnswers,
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(
            Effect.mapError((cause) => new UserQuestionError({ reason: "dispatch_failed", cause })),
          );
      } else {
        const text = formatQuestionFollowUpMessage(record, normalizedAnswers, {
          overturnedAssumption,
          previousAnswers,
        });
        const activeRun = threadRecords.runs.find(
          (run) => !ThreadManagementService.isTerminalRunStatus(run.status),
        );
        const primaryCommandId = CommandId.make(`cmd:user-question-followup:${yield* nextUuid()}`);
        const primaryMessageId = buildUserQuestionFollowUpMessageId(
          record.id,
          yield* nextUuid(),
          false,
        );
        const fallbackCommandId = CommandId.make(
          `cmd:user-question-followup-q:${yield* nextUuid()}`,
        );
        const fallbackMessageId = buildUserQuestionFollowUpMessageId(
          record.id,
          yield* nextUuid(),
          true,
        );
        yield* threadManagement
          .dispatch({
            type: "message.dispatch",
            commandId: primaryCommandId,
            threadId: record.threadId,
            messageId: primaryMessageId,
            text,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode:
              activeRun !== undefined
                ? { type: "steer_active", targetRunId: activeRun.id }
                : { type: "queue_after_active" },
          })
          .pipe(
            Effect.catch(() =>
              threadManagement.dispatch({
                type: "message.dispatch",
                commandId: fallbackCommandId,
                threadId: record.threadId,
                messageId: fallbackMessageId,
                text,
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "queue_after_active" },
              }),
            ),
            Effect.mapError((cause) => new UserQuestionError({ reason: "dispatch_failed", cause })),
          );
      }

      const updated = yield* publishUpsert(record.id);
      if (updated === undefined) {
        return yield* new UserQuestionError({ reason: "not_found" });
      }
      return updated;
    },
  );

  const acceptAssumption: UserQuestions["Service"]["acceptAssumption"] = Effect.fn(
    "UserQuestions.acceptAssumption",
  )(function* (input) {
    const record = yield* loadById(input.questionId);
    if (record === undefined) {
      return yield* new UserQuestionError({ reason: "not_found" });
    }
    if (record.assumption === null) {
      return yield* new UserQuestionError({ reason: "invalid_state" });
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE user_questions
      SET status = 'accepted', accepted_at = ${nowIso}, dismissed_at = NULL, updated_at = ${nowIso}
      WHERE id = ${record.id}
    `.pipe(Effect.mapError(storageError));
    const updated = yield* publishUpsert(record.id);
    if (updated === undefined) {
      return yield* new UserQuestionError({ reason: "not_found" });
    }
    return updated;
  });

  const dismiss: UserQuestions["Service"]["dismiss"] = Effect.fn("UserQuestions.dismiss")(
    function* (input) {
      const record = yield* loadById(input.questionId);
      if (record === undefined) {
        return yield* new UserQuestionError({ reason: "not_found" });
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE user_questions
        SET status = 'dismissed', dismissed_at = ${nowIso}, updated_at = ${nowIso}
        WHERE id = ${record.id}
      `.pipe(Effect.mapError(storageError));
      if (isOpenPromptStatus(record.status) && record.requestId !== null) {
        yield* threadManagement
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make(`cmd:user-question-dismiss:${yield* nextUuid()}`),
            threadId: record.threadId,
            requestId: record.requestId,
            decision: "cancel",
          })
          .pipe(Effect.ignore);
      }
      const updated = yield* publishUpsert(record.id);
      if (updated === undefined) {
        return yield* new UserQuestionError({ reason: "not_found" });
      }
      return updated;
    },
  );

  const reopen: UserQuestions["Service"]["reopen"] = Effect.fn("UserQuestions.reopen")(
    function* (input) {
      const record = yield* loadById(input.questionId);
      if (record === undefined) {
        return yield* new UserQuestionError({ reason: "not_found" });
      }
      if (record.status === "pending") {
        return yield* new UserQuestionError({ reason: "invalid_state" });
      }
      const nextStatus: UserQuestionStatus =
        record.assumption !== null
          ? "assumed"
          : record.waitingReason !== null
            ? "awaiting_user"
            : "unanswered";
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE user_questions
        SET status = ${nextStatus}, accepted_at = NULL, dismissed_at = NULL, updated_at = ${nowIso}
        WHERE id = ${record.id}
      `.pipe(Effect.mapError(storageError));
      const updated = yield* publishUpsert(record.id);
      if (updated === undefined) {
        return yield* new UserQuestionError({ reason: "not_found" });
      }
      return updated;
    },
  );

  return UserQuestions.of({
    list,
    subscribe,
    askAndWait,
    recordAssumption,
    keepQuestionOpen,
    answer,
    acceptAssumption,
    dismiss,
    reopen,
  });
});

export const layer = Layer.effect(UserQuestions, make);
