import { describe, expect, it } from "vite-plus/test";
import {
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { UserQuestionId, type UserQuestionRecord } from "@t3tools/contracts/userQuestion";
import {
  buildUserQuestionFollowUpMessageId,
  formatUserQuestionFollowUpMessage,
  parseAnsweredQuestionMessageId,
  parseUserQuestionFollowUpMessage,
} from "@t3tools/shared/questionAnswers";
import * as DateTime from "effect/DateTime";

import {
  buildQuestionSubmissionAnswers,
  deriveUserQuestionStepProgress,
  filterUserQuestions,
  haveQuestionAnswersChanged,
  initialQuestionCustomText,
  initialQuestionSelections,
  isQuestionSelectionComplete,
  isSidebarCatchUpQuestion,
  isUserQuestionAttentionStatus,
  resolveAnsweredQuestionMessage,
} from "./userQuestion.ts";

const runtimeQuestion: OrchestrationV2UserInputQuestion = {
  id: "runtime",
  header: "Runtime",
  question: "Which agent runtime should CloudMachineDO use?",
  options: [
    { label: "PiDurable", description: "Durable across hibernation", recommended: true },
    { label: "Codex wasm64", description: "Runs inside Linux guest" },
  ],
  multiSelect: false,
};

const multiQuestion: OrchestrationV2UserInputQuestion = {
  id: "targets",
  header: "Targets",
  question: "Which surfaces should ship?",
  options: [
    { label: "Web", description: "Web and desktop", value: "web" },
    { label: "Mobile", description: "iOS and Android", value: "mobile" },
  ],
  multiSelect: true,
};

function makeRecord(overrides: Partial<UserQuestionRecord> = {}): UserQuestionRecord {
  return {
    id: UserQuestionId.make("uq:thread-1:run-1:req-1"),
    threadId: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    threadTitle: "Run D7 Cloud",
    runId: RunId.make("run-1"),
    nodeId: NodeId.make("node-1"),
    requestId: RuntimeRequestId.make("req:user-question:thread-1:run-1:req-1"),
    status: "answered",
    questions: [runtimeQuestion],
    waitingReason: null,
    assumption: null,
    answer: {
      answers: { runtime: "I dont think codex will load in DO limited memory" },
      answeredAt: "2026-12-28T14:41:00.000Z",
    },
    acceptedAt: null,
    dismissedAt: null,
    createdAt: "2026-12-28T14:38:00.000Z",
    updatedAt: "2026-12-28T14:41:00.000Z",
    ...overrides,
  };
}

describe("answered question message resolution", () => {
  it("parses async-answer and embedded or legacy user-question-answer message ids", () => {
    expect(parseAnsweredQuestionMessageId("async-answer:req:1")).toEqual({
      kind: "async-answer",
      requestId: RuntimeRequestId.make("req:1"),
    });
    const encodedId = buildUserQuestionFollowUpMessageId("uq:thread-1:run-1:req-1", "abc-123");
    expect(parseAnsweredQuestionMessageId(encodedId)).toEqual({
      kind: "user-question-answer",
      questionId: UserQuestionId.make("uq:thread-1:run-1:req-1"),
    });
    expect(parseAnsweredQuestionMessageId("user-question-answer:plain-uuid")).toEqual({
      kind: "user-question-answer",
      questionId: undefined,
    });
    expect(parseAnsweredQuestionMessageId("msg-normal")).toBeNull();
  });

  it("resolves async-answer messages with turn item metadata and matching UserQuestionRecord", () => {
    const requestId = RuntimeRequestId.make("req:user-question:thread-1:run-1:req-1");
    const record = makeRecord({ requestId });
    const now = DateTime.makeUnsafe("2026-12-28T14:41:00.000Z");
    const turnItem: Extract<OrchestrationV2TurnItem, { type: "user_input_request" }> = {
      id: TurnItemId.make("turn-item-1"),
      threadId: ThreadId.make("thread-1"),
      runId: RunId.make("run-1"),
      nodeId: NodeId.make("node-1"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Runtime",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_input_request",
      requestId,
      questions: [runtimeQuestion],
      questionAnswer: {
        requestId,
        answers: { runtime: "I dont think codex will load in DO limited memory" },
        attachmentsByQuestionId: {},
        questionTextById: { runtime: runtimeQuestion.question },
      },
    };

    const resolved = resolveAnsweredQuestionMessage({
      message: {
        id: `async-answer:${requestId}`,
        text: `${runtimeQuestion.question}\nI dont think codex will load in DO limited memory`,
      },
      userQuestions: [record],
      userInputItemsByRequestId: new Map([[requestId, turnItem]]),
    });

    expect(resolved?.kind).toBe("answered");
    expect(resolved?.record?.id).toBe(record.id);
    expect(resolved?.entries).toEqual([
      {
        id: "runtime",
        header: "Runtime",
        question: runtimeQuestion.question,
        answerText: "I dont think codex will load in DO limited memory",
        selectedOptionLabels: [],
        customAnswerText: "I dont think codex will load in DO limited memory",
        noneSelected: false,
        attachments: [],
      },
    ]);
  });

  it("resolves follow-up update messages and matches option labels vs custom text", () => {
    const record = makeRecord({
      questions: [runtimeQuestion],
      answer: {
        answers: { runtime: "PiDurable" },
        answeredAt: "2026-12-28T14:45:00.000Z",
      },
    });
    const text = formatUserQuestionFollowUpMessage({
      questions: [runtimeQuestion],
      answers: { runtime: "PiDurable" },
      previousAnswers: { runtime: "Codex wasm64" },
    });
    const parsed = parseUserQuestionFollowUpMessage(text);
    expect(parsed?.kind).toBe("updated");
    expect(parsed?.entries[0]?.previousAnswerText).toBe("Codex wasm64");

    const resolved = resolveAnsweredQuestionMessage({
      message: {
        id: buildUserQuestionFollowUpMessageId(record.id, "uuid-1"),
        text,
      },
      userQuestions: [record],
      userInputItemsByRequestId: new Map(),
    });
    expect(resolved?.kind).toBe("updated");
    expect(resolved?.record?.id).toBe(record.id);
    expect(resolved?.entries[0]?.selectedOptionLabels).toEqual(["PiDurable"]);
    expect(resolved?.entries[0]?.customAnswerText).toBeUndefined();
    expect(resolved?.entries[0]?.previousAnswerText).toBe("Codex wasm64");
  });

  it("initializes and diffs multi-select selections combined with custom text", () => {
    const baseline = { targets: ["web", "Desktop too"] };
    const selected = initialQuestionSelections([multiQuestion], baseline);
    const custom = initialQuestionCustomText([multiQuestion], baseline);
    expect(selected).toEqual({ targets: ["web"] });
    expect(custom).toEqual({ targets: "Desktop too" });

    const unchanged = buildQuestionSubmissionAnswers([multiQuestion], selected, custom);
    expect(haveQuestionAnswersChanged([multiQuestion], baseline, unchanged)).toBe(false);

    const changed = buildQuestionSubmissionAnswers(
      [multiQuestion],
      { targets: ["web", "mobile"] },
      custom,
    );
    expect(haveQuestionAnswersChanged([multiQuestion], baseline, changed)).toBe(true);

    // Enforces all required questions and respects allowCustomAnswer: false.
    expect(
      buildQuestionSubmissionAnswers([runtimeQuestion, multiQuestion], { targets: ["web"] }, {}),
    ).toBeNull();
    expect(
      buildQuestionSubmissionAnswers(
        [{ ...runtimeQuestion, allowCustomAnswer: false }],
        {},
        { runtime: "Ignored custom text" },
      ),
    ).toBeNull();
    expect(buildQuestionSubmissionAnswers([multiQuestion], { targets: [] }, {})).toEqual({
      targets: [],
    });

    // Optional minSelections validates checked options only, while allowing Other alone.
    const optionalMin = { ...multiQuestion, minSelections: 2 };
    expect(
      buildQuestionSubmissionAnswers([optionalMin], { targets: ["web"] }, { targets: "Desktop" }),
    ).toBeNull();
    expect(isQuestionSelectionComplete(optionalMin, ["web"], "Desktop")).toBe(false);
    expect(buildQuestionSubmissionAnswers([optionalMin], {}, { targets: "Desktop" })).toEqual({
      targets: ["Desktop"],
    });
    expect(isQuestionSelectionComplete(optionalMin, [], "Desktop")).toBe(true);

    // Editing another question preserves an unchanged attachment-only ("") baseline answer.
    const attachmentQuestion: OrchestrationV2UserInputQuestion = {
      id: "photo",
      header: "Photo",
      question: "Attach a screenshot",
      options: [],
      multiSelect: false,
    };
    const attachmentBaseline = { photo: "", runtime: "PiDurable" };
    expect(
      buildQuestionSubmissionAnswers(
        [attachmentQuestion, runtimeQuestion],
        { runtime: ["Codex wasm64"] },
        {},
        attachmentBaseline,
      ),
    ).toEqual({ photo: "", runtime: "Codex wasm64" });
    expect(
      buildQuestionSubmissionAnswers(
        [attachmentQuestion, runtimeQuestion],
        { runtime: ["Codex wasm64"] },
        {},
      ),
    ).toBeNull();
  });

  it("filters questions by project scope, excluded environments, and search query", () => {
    const qD7 = {
      environmentId: "env-a",
      question: makeRecord({
        id: UserQuestionId.make("q-d7"),
        threadId: ThreadId.make("t-d7"),
        projectId: ProjectId.make("p-d7"),
        threadTitle: "Workstream visibility",
        questions: [runtimeQuestion],
      }),
    };
    const qRekernel = {
      environmentId: "env-a",
      question: makeRecord({
        id: UserQuestionId.make("q-rekernel"),
        threadId: ThreadId.make("t-rk"),
        projectId: null,
        threadTitle: "Fork mode address space",
        questions: [multiQuestion],
      }),
    };
    const qOtherEnv = {
      environmentId: "env-b",
      question: makeRecord({
        id: UserQuestionId.make("q-other-env"),
        threadId: ThreadId.make("t-other"),
        projectId: ProjectId.make("p-d7"),
        threadTitle: "Remote question",
        questions: [runtimeQuestion],
      }),
    };
    const entries = [qD7, qRekernel, qOtherEnv];
    const threadProjectIdByKey = new Map([["env-a:t-rk", "p-rk"]]);
    const projectTitleByKey = new Map([
      ["env-a:p-d7", "d7"],
      ["env-a:p-rk", "rekernel"],
    ]);

    expect(
      filterUserQuestions(entries, {
        scopedProjectKeys: new Set(["env-a:p-rk"]),
        threadProjectIdByKey,
      }).map((e) => e.question.id),
    ).toEqual(["q-rekernel"]);

    expect(
      filterUserQuestions(entries, {
        excludedEnvironmentIds: new Set(["env-b"]),
      }).map((e) => e.question.id),
    ).toEqual(["q-d7", "q-rekernel"]);

    expect(
      filterUserQuestions(entries, {
        searchQuery: "rekernel surfaces",
        threadProjectIdByKey,
        projectTitleByKey,
      }).map((e) => e.question.id),
    ).toEqual(["q-rekernel"]);
  });

  it("treats only timed-out and assumed questions as sidebar attention statuses", () => {
    expect(isUserQuestionAttentionStatus("pending")).toBe(false);
    expect(isUserQuestionAttentionStatus("awaiting_user")).toBe(true);
    expect(isUserQuestionAttentionStatus("unanswered")).toBe(true);
    expect(isUserQuestionAttentionStatus("assumed")).toBe(true);
    expect(isUserQuestionAttentionStatus("answered")).toBe(false);
    expect(isUserQuestionAttentionStatus("accepted")).toBe(false);
    expect(isUserQuestionAttentionStatus("dismissed")).toBe(false);

    // Sidebar catch-up excludes live pending and ordinarily answered questions,
    // while retaining timed-out, assumed, and resolved assumption/timeout history.
    expect(
      isSidebarCatchUpQuestion(
        makeRecord({ status: "pending", assumption: null, waitingReason: null }),
      ),
    ).toBe(false);
    expect(
      isSidebarCatchUpQuestion(
        makeRecord({ status: "answered", assumption: null, waitingReason: null }),
      ),
    ).toBe(false);
    expect(
      isSidebarCatchUpQuestion(makeRecord({ status: "awaiting_user", waitingReason: "Blocked" })),
    ).toBe(true);
    expect(
      isSidebarCatchUpQuestion(makeRecord({ status: "unanswered", waitingReason: null })),
    ).toBe(true);
    expect(
      isSidebarCatchUpQuestion(
        makeRecord({
          status: "accepted",
          assumption: {
            selections: { runtime: "PiDurable" },
            reasoning: "Best fit",
            recordedAt: "2026-12-28T14:40:00.000Z",
          },
        }),
      ),
    ).toBe(true);
    expect(
      isSidebarCatchUpQuestion(makeRecord({ status: "answered", waitingReason: "Needed scope" })),
    ).toBe(true);
  });

  it("derives per-step advance readiness independently from full submission completeness", () => {
    const secondQuestion: OrchestrationV2UserInputQuestion = {
      id: "destinations",
      header: "Destinations",
      question: "Where should voice transcripts go?",
      options: [
        { label: "Composer", description: "Insert into composer" },
        { label: "Auto-send", description: "Send immediately" },
      ],
      multiSelect: false,
    };
    const questions = [runtimeQuestion, secondQuestion];

    // Step 0 unanswered: cannot advance or submit yet.
    expect(
      deriveUserQuestionStepProgress({
        questions,
        selectedByQuestionId: {},
        customTextByQuestionId: {},
        activeIndex: 0,
      }),
    ).toMatchObject({
      questionIndex: 0,
      isLastQuestion: false,
      canAdvance: false,
      submissionAnswers: null,
    });

    // Step 0 answered while step 1 is still unanswered: can advance to next, cannot submit yet.
    expect(
      deriveUserQuestionStepProgress({
        questions,
        selectedByQuestionId: { runtime: ["PiDurable"] },
        customTextByQuestionId: {},
        activeIndex: 0,
      }),
    ).toMatchObject({
      questionIndex: 0,
      isLastQuestion: false,
      canAdvance: true,
      submissionAnswers: null,
    });

    // Custom "Other" text on step 0 also enables advancing.
    expect(
      deriveUserQuestionStepProgress({
        questions,
        selectedByQuestionId: {},
        customTextByQuestionId: { runtime: "Custom runtime" },
        activeIndex: 0,
      }),
    ).toMatchObject({
      questionIndex: 0,
      isLastQuestion: false,
      canAdvance: true,
      submissionAnswers: null,
    });

    // On last question with all answered: ready to submit.
    expect(
      deriveUserQuestionStepProgress({
        questions,
        selectedByQuestionId: { runtime: ["PiDurable"], destinations: ["Composer"] },
        customTextByQuestionId: {},
        activeIndex: 1,
      }),
    ).toMatchObject({
      questionIndex: 1,
      isLastQuestion: true,
      canAdvance: true,
      submissionAnswers: { runtime: "PiDurable", destinations: "Composer" },
    });

    // Optional single-select can advance while untouched; optional multi-select enforces minSelections when partially checked.
    const optionalSingle: OrchestrationV2UserInputQuestion = {
      ...runtimeQuestion,
      required: false,
    };
    const optionalMultiWithMin: OrchestrationV2UserInputQuestion = {
      ...multiQuestion,
      required: false,
      minSelections: 2,
    };
    expect(
      deriveUserQuestionStepProgress({
        questions: [optionalSingle, secondQuestion],
        selectedByQuestionId: {},
        customTextByQuestionId: {},
        activeIndex: 0,
      }).canAdvance,
    ).toBe(true);
    expect(
      deriveUserQuestionStepProgress({
        questions: [optionalMultiWithMin, secondQuestion],
        selectedByQuestionId: { targets: ["web"] },
        customTextByQuestionId: {},
        activeIndex: 0,
      }).canAdvance,
    ).toBe(false);
  });
});
