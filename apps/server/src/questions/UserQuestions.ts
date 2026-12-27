import {
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpAskUserQuestionEntry,
  OrchestratorMcpAskUserQuestionResult,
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
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ClientActivity from "../environment/ClientActivity.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const USER_QUESTION_INACTIVE_WAIT_MS = 3 * 60 * 1_000;
const USER_QUESTION_MAX_WAIT_MS = 60 * 60 * 1_000;
const USER_QUESTION_POLL_INTERVAL_MS = 500;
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
  assumption: Schema.NullOr(AssumptionJson),
  answer: Schema.NullOr(AnswerJson),
  acceptedAt: Schema.NullOr(Schema.String),
  dismissedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(StoredRow));

const toRecord = (row: typeof StoredRow.Type): UserQuestionRecord => ({
  id: row.id,
  threadId: row.threadId,
  projectId: row.projectId,
  threadTitle: row.threadTitle,
  runId: row.runId,
  nodeId: row.nodeId,
  requestId: row.requestId,
  status: row.status,
  questions: row.questions,
  assumption: row.assumption,
  answer: row.answer,
  acceptedAt: row.acceptedAt,
  dismissedAt: row.dismissedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const stablePart = (value: string) =>
  value.replace(/[^a-zA-Z0-9:_-]+/g, "_").slice(0, 64) || "item";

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

function formatAnswerValue(value: UserQuestionAnswerValue | undefined): string {
  if (value === undefined) return "(no answer)";
  if (typeof value === "string") return value.trim() || "(no answer)";
  return value.length > 0 ? value.join(", ") : "(none selected)";
}

function formatQuestionFollowUpMessage(
  record: UserQuestionRecord,
  answers: UserQuestionAnswersRecord,
  overturnedAssumption: boolean,
): string {
  const header = overturnedAssumption
    ? "The user reviewed your recorded assumption and provided their answer:"
    : "The user answered your earlier question:";
  const lines = record.questions.map((question) => {
    const userAnswer = formatAnswerValue(answers[question.id]);
    const assumed = record.assumption?.selections[question.id];
    const assumedLine =
      overturnedAssumption && assumed !== undefined
        ? `\n- Previously assumed: ${formatAnswerValue(assumed)}`
        : "";
    return `**${question.header}**: ${question.question}${assumedLine}\n- User's answer: ${userAnswer}`;
  });
  return `${header}\n\n${lines.join("\n\n")}`;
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
  const updates = yield* PubSub.unbounded<UserQuestionsStreamEvent>();
  const nextUuid = () => random.uuidV4().pipe(Effect.orDie);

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
    return row === undefined ? undefined : toRecord(row);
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
                  WHEN 'unanswered' THEN 1
                  WHEN 'assumed' THEN 2
                  ELSE 3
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
                AND q.status IN ('pending', 'unanswered', 'assumed')
                AND (t.deleted_at IS NULL)
              ORDER BY
                CASE q.status
                  WHEN 'pending' THEN 0
                  WHEN 'unanswered' THEN 1
                  WHEN 'assumed' THEN 2
                  ELSE 3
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
                  WHEN 'unanswered' THEN 1
                  WHEN 'assumed' THEN 2
                  ELSE 3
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
                q.assumption_json AS "assumption",
                q.answer_json AS "answer",
                q.accepted_at AS "acceptedAt",
                q.dismissed_at AS "dismissedAt",
                q.created_at AS "createdAt",
                q.updated_at AS "updatedAt"
              FROM user_questions q
              LEFT JOIN orchestration_v2_projection_threads t
                ON t.thread_id = q.thread_id
              WHERE q.status IN ('pending', 'unanswered', 'assumed')
                AND (t.deleted_at IS NULL)
              ORDER BY
                CASE q.status
                  WHEN 'pending' THEN 0
                  WHEN 'unanswered' THEN 1
                  WHEN 'assumed' THEN 2
                  ELSE 3
                END ASC,
                q.updated_at DESC
              LIMIT 200
            `
    ).pipe(Effect.flatMap(decodeRows), Effect.mapError(storageError));
    return { questions: rows.map(toRecord) };
  });

  const publishUpsert = (questionId: UserQuestionId) =>
    loadById(questionId).pipe(
      Effect.tap((record) =>
        record === undefined
          ? Effect.void
          : PubSub.publish(updates, { type: "upsert", question: record }),
      ),
    );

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
    readonly action: "open" | "close";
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

      const stableKey = `${stablePart(input.threadId)}:${stablePart(input.runId)}:${stablePart(input.requestKey)}`;
      const questionId = UserQuestionId.make(`uq:${stableKey}`);
      const requestId = RuntimeRequestId.make(`req:user-question:${stableKey}`);
      const turnItemId = TurnItemId.make(`turn-item:user-question:${stableKey}`);

      const questionsJson = yield* encodeQuestions(normalizedQuestions).pipe(
        Effect.mapError(storageError),
      );

      yield* sql`
        INSERT INTO user_questions (
          id, thread_id, project_id, run_id, node_id, request_id,
          status, questions_json, assumption_json, answer_json,
          accepted_at, dismissed_at, created_at, updated_at
        )
        VALUES (
          ${questionId}, ${input.threadId}, ${input.projectId}, ${input.runId}, ${input.nodeId}, ${requestId},
          'pending', ${questionsJson}, NULL, NULL,
          NULL, NULL, ${nowIso}, ${nowIso}
        )
        ON CONFLICT(id) DO UPDATE SET
          status = CASE WHEN user_questions.status = 'pending' THEN 'pending' ELSE user_questions.status END,
          updated_at = ${nowIso}
      `.pipe(Effect.mapError(storageError));
      yield* publishUpsert(questionId);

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

              // Check 3-minute inactivity threshold (and 1-hour hard cap).
              const nowMs = yield* Clock.currentTimeMillis;
              const elapsedMs = nowMs - askedAtMs;
              if (elapsedMs >= maxWaitMs) {
                return { kind: "user_inactive" as const };
              }
              if (elapsedMs >= waitInactiveMs) {
                const userActive = yield* clientActivity.isUserActiveWithin(waitInactiveMs);
                if (!userActive) {
                  return { kind: "user_inactive" as const };
                }
              }

              yield* Effect.sleep(Duration.millis(USER_QUESTION_POLL_INTERVAL_MS));
            }
          }),
        (_, exit) =>
          Exit.isSuccess(exit) &&
          (exit.value.kind === "answered" || exit.value.kind === "dismissed")
            ? Effect.void
            : closeLiveCard.pipe(
                Effect.andThen(
                  !Exit.isSuccess(exit)
                    ? Effect.gen(function* () {
                        const closedAt = DateTime.formatIso(yield* DateTime.now);
                        yield* sql`
                          UPDATE user_questions
                          SET status = 'dismissed', dismissed_at = ${closedAt}, updated_at = ${closedAt}
                          WHERE id = ${questionId} AND status = 'pending'
                        `.pipe(Effect.ignore);
                        yield* publishUpsert(questionId).pipe(Effect.ignore);
                      })
                    : Effect.void,
                ),
              ),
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
          SET status = 'answered', answer_json = ${answerJson}, updated_at = ${finishedIso}
          WHERE id = ${questionId} AND status = 'pending'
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
      questionId = UserQuestionId.make(`uq:${stablePart(input.threadId)}:${yield* nextUuid()}`);
    }

    const normalizedSelections = normalizeAnswerRecord(questions, input.selections);
    const assumption: UserQuestionAssumption = {
      selections: normalizedSelections,
      reasoning: input.reasoning.trim(),
      recordedAt: nowIso,
    };
    const assumptionJson = yield* encodeAssumption(assumption).pipe(Effect.mapError(storageError));

    if (existingRecord !== undefined) {
      if (
        existingRecord.status === "pending" &&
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
      yield* sql`
        UPDATE user_questions
        SET status = 'assumed', assumption_json = ${assumptionJson}, updated_at = ${nowIso}
        WHERE id = ${questionId}
      `.pipe(Effect.mapError(storageError));
    } else {
      const questionsJson = yield* encodeQuestions(questions).pipe(Effect.mapError(storageError));
      yield* sql`
        INSERT INTO user_questions (
          id, thread_id, project_id, run_id, node_id, request_id,
          status, questions_json, assumption_json, answer_json,
          accepted_at, dismissed_at, created_at, updated_at
        )
        VALUES (
          ${questionId}, ${input.threadId}, ${input.projectId}, ${input.runId}, ${input.nodeId}, NULL,
          'assumed', ${questionsJson}, ${assumptionJson}, NULL,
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

  const answer: UserQuestions["Service"]["answer"] = Effect.fn("UserQuestions.answer")(
    function* (input) {
      const record = yield* loadById(input.questionId);
      if (record === undefined) {
        return yield* new UserQuestionError({ reason: "not_found" });
      }
      const normalizedAnswers = normalizeAnswerRecord(record.questions, input.answers);
      const hasAnyAnswer = Object.values(normalizedAnswers).some((value) =>
        typeof value === "string" ? value.trim().length > 0 : value.length > 0,
      );
      if (!hasAnyAnswer) {
        return yield* new UserQuestionError({ reason: "invalid_answers" });
      }

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const overturnedAssumption = record.status === "assumed" || record.assumption !== null;

      if (record.status === "pending" && record.requestId !== null) {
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
      }

      const answerPayload: UserQuestionAnswer = {
        answers: normalizedAnswers,
        answeredAt: nowIso,
        ...(overturnedAssumption ? { overturnedAssumption: true } : {}),
      };
      const answerJson = yield* encodeAnswer(answerPayload).pipe(Effect.mapError(storageError));
      yield* sql`
        UPDATE user_questions
        SET status = 'answered', answer_json = ${answerJson}, accepted_at = NULL, dismissed_at = NULL, updated_at = ${nowIso}
        WHERE id = ${record.id}
      `.pipe(Effect.mapError(storageError));

      if (record.status !== "pending") {
        const text = formatQuestionFollowUpMessage(record, normalizedAnswers, overturnedAssumption);
        const runsProjection = yield* threadManagement
          .getThreadRecords(record.threadId, ["runs"], { messageRoles: [], turnItemTypes: [] })
          .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
        const activeRun = runsProjection.runs.find(
          (run) => !ThreadManagementService.isTerminalRunStatus(run.status),
        );
        const primaryCommandId = CommandId.make(`cmd:user-question-followup:${yield* nextUuid()}`);
        const primaryMessageId = MessageId.make(`user-question-answer:${yield* nextUuid()}`);
        const fallbackCommandId = CommandId.make(
          `cmd:user-question-followup-q:${yield* nextUuid()}`,
        );
        const fallbackMessageId = MessageId.make(`user-question-answer-q:${yield* nextUuid()}`);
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
      if (record.status === "pending" && record.requestId !== null) {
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
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE user_questions
        SET status = 'dismissed', dismissed_at = ${nowIso}, updated_at = ${nowIso}
        WHERE id = ${record.id}
      `.pipe(Effect.mapError(storageError));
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
      const nextStatus: UserQuestionStatus = record.assumption !== null ? "assumed" : "unanswered";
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
    answer,
    acceptAssumption,
    dismiss,
    reopen,
  });
});

export const layer = Layer.effect(UserQuestions, make);
