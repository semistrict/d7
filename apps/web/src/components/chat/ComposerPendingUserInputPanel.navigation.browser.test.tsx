import {
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { UserQuestionId, type UserQuestionRecord } from "@t3tools/contracts/userQuestion";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import {
  derivePendingThreadRequests,
  makeThreadRequestsResolvedAnnouncer,
} from "@t3tools/client-runtime/state/thread-requests";
import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

vi.mock(import("../ChatMarkdown"), async (importOriginal) => ({
  ...(await importOriginal()),
  default: (({ text }: { text: string }) => <p>{text}</p>) as never,
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: (() => true) as never,
}));

import "~/index.css";

import { act, fakeTimers, render } from "../../../test/render";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { threadContextReference } from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { questionAttachmentDraftId } from "../../questionAttachments";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { UserQuestionDetailDialog } from "./UserQuestionDetailDialog";
import { pendingDraftWork } from "./pendingDraftWork";
import { usePendingThreadRequests, usePendingUserInputDraft } from "./usePendingThreadRequests";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt = {
  requestId: RuntimeRequestId.make("question-navigation"),
  createdAt: "2026-10-09T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live" as const,
  questions: [0, 1, 2].map((index) => ({
    id: `question-${index}`,
    header: `Question ${index + 1}`,
    question: `Choose for question ${index + 1}`,
    options: [{ label: "Incremental", description: "One module at a time" }],
    multiSelect: false,
  })),
};

function questionProjection(threadId: ThreadId, requestIds = ["first", "second"]) {
  const projection = makeThreadProjectionFixture();
  return {
    ...projection,
    thread: { ...projection.thread, id: threadId },
    runtimeRequests: requestIds.map((id) => ({
      id: RuntimeRequestId.make(id),
      nodeId: NodeId.make(id),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "message" as const },
      createdAt: projection.updatedAt,
      resolvedAt: null,
    })),
    turnItems: requestIds.map((id, ordinal) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: null,
      nodeId: NodeId.make(id),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: projection.updatedAt,
      completedAt: projection.updatedAt,
      updatedAt: projection.updatedAt,
      type: "user_input_request" as const,
      requestId: RuntimeRequestId.make(id),
      questions: prompt.questions,
    })),
  } satisfies OrchestrationV2ThreadProjection;
}

interface ProbeProps {
  environmentId: EnvironmentId;
  projection: OrchestrationV2ThreadProjection;
  loading?: boolean;
  draftTarget?: DraftId;
}

function useProbeRequests({ environmentId, projection, loading = false, draftTarget }: ProbeProps) {
  const promptRef = useRef("");
  const composerRef = useRef(null);
  const requests = usePendingThreadRequests({
    environmentId,
    activeThreadId: projection.thread.id,
    serverProjection: loading ? null : projection,
    pendingRequests: loading ? null : derivePendingThreadRequests(projection),
    supportsQuestionAttachments: false,
    composerDraftTarget: draftTarget ?? { environmentId, threadId: projection.thread.id },
    setComposerDraftPrompt: (target, prompt) =>
      useComposerDraftStore.getState().setPrompt(target, prompt),
    promptRef,
    composerRef,
    setThreadError: () => {},
  });
  const draft = usePendingUserInputDraft({
    environmentId,
    activeThreadId: projection.thread.id,
    activePendingUserInput: requests.activePendingUserInput,
    supportsQuestionAttachments: false,
  });
  return { ...requests, ...draft };
}

let requests: ReturnType<typeof useProbeRequests>;

function PendingRequestsProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  useLayoutEffect(() => {
    requests = state;
  });
  return null;
}

it("retains answers, selections and question position after leaving chat, including while the projection reloads", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("remount-environment");
  const projection = questionProjection(threadRef.threadId);
  const probe = (loading = false) => (
    <PendingRequestsProbe environmentId={environmentId} projection={projection} loading={loading} />
  );
  await using screen = await render(probe());
  await act(() =>
    requests.onChangeActivePendingUserInputCustomAnswer("question-0", "Keep my text"),
  );
  await act(() => requests.onAdvanceActivePendingUserInput());
  await act(() => requests.onSelectActivePendingUserInputOption("question-1", "Incremental"));
  await act(() => requests.onAdvanceActivePendingUserInput());
  const expected = {
    activePendingQuestionIndex: 2,
    activePendingDraftAnswers: {
      "question-0": { customAnswer: "Keep my text" },
      "question-1": { selectedOptionValues: ["Incremental"] },
    },
  };
  expect(requests).toMatchObject(expected);

  // New thread and Settings both unmount the chat that owns this hook.
  await screen.rerender(null);
  await screen.rerender(probe());
  expect(requests).toMatchObject(expected);

  await screen.rerender(null);
  await screen.rerender(probe(true));
  expect(requests.activePendingUserInput).toBeNull();
  await screen.rerender(probe());
  expect(requests).toMatchObject(expected);
});

function QuestionPositionProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  return (
    <>
      <output>Question {state.activePendingQuestionIndex + 1}</output>
      <button
        type="button"
        onClick={() => state.onSelectActivePendingUserInputOption("question-0", "Incremental")}
      >
        Choose Incremental
      </button>
      <button type="button" onClick={() => state.onAdvanceActivePendingUserInput()}>
        Submit
      </button>
    </>
  );
}

it("stays on an unanswered question or one with pending draft work when the composer submits", async () => {
  const environmentId = EnvironmentId.make("unanswered-environment");
  await using screen = await render(
    <QuestionPositionProbe
      environmentId={environmentId}
      projection={questionProjection(threadRef.threadId)}
    />,
  );
  const submit = screen.getByRole("button", { name: "Submit" });
  await userEvent.click(submit);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Question 1");

  await userEvent.click(screen.getByRole("button", { name: "Choose Incremental" }));
  const questionKey = questionAttachmentDraftId(
    environmentId,
    threadRef.threadId,
    "first",
    "question-0",
  );
  pendingDraftWork.begin(questionKey);
  try {
    await userEvent.click(submit);
    await expect.element(screen.getByRole("status")).toHaveTextContent("Question 1");
  } finally {
    pendingDraftWork.end(questionKey);
  }

  await userEvent.click(submit);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Question 2");
});

function PanelProbe(props: ProbeProps) {
  const state = useProbeRequests(props);
  return (
    <>
      <button type="button">Elsewhere</button>
      <input
        aria-label="Answer"
        value={state.activePendingProgress?.customAnswer ?? ""}
        onChange={(event) =>
          state.onChangeActivePendingUserInputCustomAnswer(
            `question-${state.activePendingQuestionIndex}`,
            event.target.value,
          )
        }
      />
      <ComposerPendingUserInputPanel
        pendingUserInputs={state.pendingUserInputs}
        cwd={undefined}
        threadRef={threadRef}
        respondingRequestIds={[]}
        answers={state.activePendingDraftAnswers}
        questionIndex={state.activePendingQuestionIndex}
        onToggleOption={state.onSelectActivePendingUserInputOption}
        onAdvance={state.onAdvanceActivePendingUserInput}
        onDismiss={() => {}}
      />
    </>
  );
}

it("keeps keyboard focus on the options when an answer moves to the next question", async () => {
  await using screen = await render(
    <PanelProbe
      environmentId={EnvironmentId.make("focus-environment")}
      projection={questionProjection(threadRef.threadId)}
    />,
  );
  using _timers = fakeTimers();
  const option = screen.getByRole("button", { name: /Incremental/ });
  option.element().focus();
  await userEvent.keyboard("{Enter}");
  await act(() => vi.advanceTimersByTime(200));
  await expect.element(screen.getByText("Choose for question 2")).toBeVisible();
  await expect.element(option).toHaveFocus();
  await expect
    .element(screen.getByRole("group", { name: "Choose for question 2" }))
    .toContainElement(option.element() as HTMLElement);

  const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
  elsewhere.element().focus();
  await userEvent.keyboard("1");
  await act(() => vi.advanceTimersByTime(200));
  await expect.element(screen.getByText("Choose for question 3")).toBeVisible();
  await expect.element(elsewhere).toHaveFocus();
});

it("stays on the question when an own answer is typed right after picking an option", async () => {
  await using screen = await render(
    <PanelProbe
      environmentId={EnvironmentId.make("typed-after-pick-environment")}
      projection={questionProjection(threadRef.threadId)}
    />,
  );
  using _timers = fakeTimers();
  // userEvent.click and type advance fake timers while they run; keyboard does not.
  screen
    .getByRole("button", { name: /Incremental/ })
    .element()
    .focus();
  await userEvent.keyboard("{Enter}");
  screen.getByRole("textbox", { name: "Answer" }).element().focus();
  await userEvent.keyboard("s");
  await act(() => vi.advanceTimersByTime(200));
  await expect.element(screen.getByText("Choose for question 1")).toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "Answer" })).toHaveValue("s");
});

it("isolates drafts by environment, thread and request and discards only resolved requests", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("scope-environment");
  const projection = questionProjection(threadRef.threadId);
  const scopes = [
    { environmentId, projection },
    { environmentId: EnvironmentId.make("other-environment"), projection },
    { environmentId, projection: questionProjection(ThreadId.make("other-thread")) },
    { environmentId, projection: questionProjection(threadRef.threadId, ["second", "first"]) },
  ];
  await using screen = await render(null);
  const show = (scope: ComponentProps<typeof PendingRequestsProbe>) =>
    screen.rerender(<PendingRequestsProbe {...scope} />);
  for (const [index, scope] of scopes.entries()) {
    await show(scope);
    expect(requests.activePendingQuestionIndex).toBe(0);
    expect(requests.activePendingDraftAnswers["question-0"]?.customAnswer).toBeUndefined();
    await act(() =>
      requests.onChangeActivePendingUserInputCustomAnswer("question-0", `Answer ${index}`),
    );
    await act(() => requests.onAdvanceActivePendingUserInput());
  }

  // "first" was answered on another device.
  await show({
    environmentId,
    projection: {
      ...projection,
      runtimeRequests: projection.runtimeRequests.map((request) =>
        request.id === "first"
          ? { ...request, status: "resolved", resolvedAt: projection.updatedAt }
          : request,
      ),
    },
  });
  expect(requests.activePendingUserInput?.requestId).toBe("second");
  await act(() =>
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadRef.threadId,
    )([
      { id: RuntimeRequestId.make("first"), status: "resolved" },
      { id: RuntimeRequestId.make("second"), status: "pending" },
    ]),
  );
  for (const [index, scope] of scopes.entries()) {
    await show(scope);
    expect(requests.activePendingQuestionIndex).toBe(index === 0 ? 0 : 1);
    expect(requests.activePendingDraftAnswers["question-0"]?.customAnswer).toBe(
      index === 0 ? undefined : `Answer ${index}`,
    );
  }
});

it.each([
  { name: "sets the custom answer's image aside with its text", text: "Maybe this shade", held: 0 },
  { name: "sets an image-only custom answer aside", text: "", held: 0 },
  {
    name: "keeps the custom answer and its image when the composer has no room for it",
    text: "Maybe this shade",
    held: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  },
])("$name when an option replaces it", async ({ text, held }) => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make(
    `displaced-attachments-environment-${held}-${text.length}`,
  );
  const projection = questionProjection(threadRef.threadId, ["displaced"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "displaced",
    "question-0",
  );
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  if (text) {
    await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", text));
  }
  const image = (id: string) => ({
    type: "image" as const,
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 5,
    previewUrl: `blob:${id}`,
    file: new File([id], `${id}.png`, { type: "image/png" }),
  });
  useComposerDraftStore.getState().addImages(
    threadDraft,
    Array.from({ length: held }, (_, index) => image(`held-${index}`)),
  );
  useComposerDraftStore.getState().addImages(questionDraft, [image("shade")]);

  let taken = false;
  await act(() => {
    taken = requests.onSelectActivePendingUserInputOption("question-0", "Incremental");
  });

  const store = useComposerDraftStore.getState();
  const ids = (draft: typeof threadDraft | typeof questionDraft) =>
    (store.getComposerDraft(draft)?.images ?? []).map(({ id }) => id);
  const moved = held === 0;
  expect(taken).toBe(moved);
  expect(store.getComposerDraft(threadDraft)?.prompt ?? "").toBe(moved ? text : "");
  expect(ids(moved ? threadDraft : questionDraft)).toContain("shade");
  expect(ids(moved ? questionDraft : threadDraft)).not.toContain("shade");
  // What is submitted: the option alone, or still the custom answer with its image.
  expect(requests.activePendingDraftAnswers["question-0"]).toMatchObject(
    moved
      ? { customAnswer: "", selectedOptionValues: ["Incremental"], attachmentCount: 0 }
      : { customAnswer: text, attachmentCount: 1 },
  );
  if (!moved) {
    expect(requests.activePendingDraftAnswers["question-0"]?.selectedOptionValues).toBeUndefined();
  }
});

it("gives the image back to a custom answer restored with undo, which keeps its thread chip", async () => {
  using _timers = fakeTimers();
  const environmentId = EnvironmentId.make("restored-attachments-environment");
  const projection = questionProjection(threadRef.threadId, ["restored"]);
  const threadDraft = { environmentId, threadId: projection.thread.id };
  const questionDraft = questionAttachmentDraftId(
    environmentId,
    projection.thread.id,
    "restored",
    "question-0",
  );
  const reference = threadContextRecord(
    { environmentId, threadId: ThreadId.make("reference-thread") },
    "Reference work",
  );
  const answer = `Like ${formatInlineContextReference(threadContextReference(reference))}`;
  await using _screen = await render(
    <PendingRequestsProbe environmentId={environmentId} projection={projection} />,
  );
  const store = useComposerDraftStore.getState();
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));
  store.setThreadContexts(questionDraft, [reference]);
  store.addImages(questionDraft, [
    {
      type: "image",
      id: "shade",
      name: "shade.png",
      mimeType: "image/png",
      sizeBytes: 5,
      previewUrl: "blob:shade",
      file: new File(["shade"], "shade.png", { type: "image/png" }),
    },
  ]);

  await act(() => requests.onSelectActivePendingUserInputOption("question-0", "Incremental"));
  expect(store.getComposerDraft(threadDraft)?.images).toHaveLength(1);
  await act(() => requests.onChangeActivePendingUserInputCustomAnswer("question-0", answer));

  expect(store.getComposerDraft(threadDraft)?.images ?? []).toEqual([]);
  expect(store.getComposerDraft(questionDraft)).toMatchObject({
    images: [expect.objectContaining({ id: "shade", previewUrl: "blob:shade" })],
    threadContexts: [reference],
  });
});

it("keeps multi-select options and Other text together without displacing typed text, and only marks answered tabs", async () => {
  const environmentId = EnvironmentId.make("multiselect-other-environment");
  const base = questionProjection(threadRef.threadId, ["multi"]);
  const multiQuestions = [
    {
      id: "question-0",
      header: "Extras",
      question: "Which extras should we include?",
      options: [
        { label: "Copy link", description: "Add copy link" },
        { label: "Mention pills", description: "Render mention pills" },
      ],
      multiSelect: true,
    },
    {
      id: "question-1",
      header: "Followup",
      question: "Pick a followup",
      options: [{ label: "Ship now", description: "Ship immediately" }],
      multiSelect: false,
    },
  ];
  const projection: OrchestrationV2ThreadProjection = {
    ...base,
    turnItems: base.turnItems.map((item) =>
      item.type === "user_input_request" ? { ...item, questions: multiQuestions } : item,
    ),
  };

  function MultiPanelProbe() {
    const state = useProbeRequests({ environmentId, projection });
    return (
      <>
        <input
          aria-label="Answer"
          value={state.activePendingProgress?.customAnswer ?? ""}
          onChange={(event) =>
            state.onChangeActivePendingUserInputCustomAnswer(
              state.activePendingProgress?.activeQuestion?.id ?? "question-0",
              event.target.value,
            )
          }
        />
        <ComposerPendingUserInputPanel
          pendingUserInputs={state.pendingUserInputs}
          cwd={undefined}
          threadRef={threadRef}
          respondingRequestIds={[]}
          answers={state.activePendingDraftAnswers}
          questionIndex={state.activePendingQuestionIndex}
          onToggleOption={state.onSelectActivePendingUserInputOption}
          onAdvance={state.onAdvanceActivePendingUserInput}
          onDismiss={() => {}}
          onSelectQuestionIndex={state.onSelectActivePendingUserInputQuestionIndex}
          onFocusCustomAnswer={() => {}}
        />
      </>
    );
  }

  await using screen = await render(<MultiPanelProbe />);

  // Neither tab has an answer yet, so neither tab shows a check icon.
  const extrasTab = screen.getByRole("tab", { name: "Extras" });
  const followupTab = screen.getByRole("tab", { name: "Followup" });
  expect(extrasTab.element().querySelector("svg")).toBeNull();
  expect(followupTab.element().querySelector("svg")).toBeNull();

  // Select an option, then type in Other, then toggle another option: all stay selected together.
  const copyLinkButton = screen.getByRole("button", { name: /Copy link/ });
  const mentionPillsButton = screen.getByRole("button", { name: /Mention pills/ });
  await userEvent.click(copyLinkButton);
  await expect.element(copyLinkButton).toHaveAttribute("aria-pressed", "true");
  expect(extrasTab.element().querySelector("svg")).not.toBeNull();
  expect(followupTab.element().querySelector("svg")).toBeNull();

  const answerInput = screen.getByRole("textbox", { name: "Answer" });
  await userEvent.click(answerInput);
  await userEvent.type(answerInput, "Also add tooltips");

  await expect.element(copyLinkButton).toHaveAttribute("aria-pressed", "true");
  await expect
    .element(screen.getByRole("button", { name: /Also add tooltips/ }))
    .toHaveAttribute("aria-pressed", "true");

  await userEvent.click(mentionPillsButton);
  await expect.element(copyLinkButton).toHaveAttribute("aria-pressed", "true");
  await expect.element(mentionPillsButton).toHaveAttribute("aria-pressed", "true");
  await expect.element(answerInput).toHaveValue("Also add tooltips");

  const threadDraft = { environmentId, threadId: projection.thread.id };
  expect(useComposerDraftStore.getState().getComposerDraft(threadDraft)?.prompt ?? "").toBe("");
});

it("steps through multi-question UserQuestionDetailDialog with Next/Previous, inline Other typing, and single-select auto-advance", async () => {
  const record: UserQuestionRecord = {
    id: UserQuestionId.make("uq:dialog-step-test"),
    threadId: threadRef.threadId,
    projectId: ProjectId.make("project-1"),
    threadTitle: "Mobile web voice input",
    runId: RunId.make("run-1"),
    nodeId: NodeId.make("node-1"),
    requestId: RuntimeRequestId.make("req:dialog-step-test"),
    status: "awaiting_user",
    questions: [
      {
        id: "scope",
        header: "Scope",
        question: "How wide should the scope be?",
        options: [
          { label: "Mobile web only", description: "Focused on mobile web", recommended: true },
          { label: "Mobile + desktop web", description: "Both surfaces" },
        ],
        multiSelect: false,
      },
      {
        id: "destinations",
        header: "Destinations",
        question: "Where should transcripts land?",
        options: [
          { label: "Composer", description: "Insert into composer" },
          { label: "Auto-send", description: "Send immediately" },
        ],
        multiSelect: false,
      },
      {
        id: "audio",
        header: "Raw audio UX",
        question: "How should raw audio behave?",
        options: [
          { label: "Keep local", description: "Discard after transcription" },
          { label: "Attach clip", description: "Also attach audio" },
        ],
        multiSelect: true,
      },
    ],
    waitingReason: "Waiting on your direction before planning.",
    inactiveAt: null,
    assumption: null,
    answer: null,
    acceptedAt: null,
    dismissedAt: null,
    createdAt: "2026-10-09T00:00:00.000Z",
    updatedAt: "2026-10-09T00:00:00.000Z",
  };

  await using screen = await render(
    <UserQuestionDetailDialog
      target={{
        kind: "record",
        environmentId: threadRef.environmentId,
        question: record,
        showThreadLink: false,
      }}
      onClose={() => {}}
    />,
  );

  // Q1 starts with a disabled Next question button instead of Submit.
  const nextButton = screen.getByRole("button", { name: "Next question" });
  await expect.element(nextButton).toBeDisabled();
  await expect.element(screen.getByText("1/3")).toBeVisible();

  // Typing in the inline "Other" option enables Next question and advances to Q2.
  const otherInput = screen.getByRole("textbox", { name: "Other: type your own answer…" });
  await userEvent.click(otherInput);
  await userEvent.type(otherInput, "Start with mobile web");
  await expect.element(nextButton).toBeEnabled();
  await userEvent.click(nextButton);

  await expect
    .element(screen.getByRole("group", { name: "Where should transcripts land?" }))
    .toBeVisible();
  await expect.element(screen.getByText("2/3")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Previous" })).toBeVisible();

  // Picking a single-select option on Q2 auto-advances to Q3.
  using _timers = fakeTimers();
  await userEvent.click(screen.getByRole("button", { name: /Composer/ }));
  await act(() => vi.advanceTimersByTime(200));

  await expect
    .element(screen.getByRole("group", { name: "How should raw audio behave?" }))
    .toBeVisible();
  await expect.element(screen.getByText("3/3")).toBeVisible();

  // Last question shows Submit answers (enabled for optional multi-select) and Previous works.
  await expect.element(screen.getByRole("button", { name: "Submit answers" })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Previous" }));
  await expect
    .element(screen.getByRole("group", { name: "Where should transcripts land?" }))
    .toBeVisible();

  // Focusing empty Other keeps the selected preset honest and Enter does not advance with empty Other.
  const composerOption = screen.getByRole("button", { name: /Composer/ });
  const q2Other = screen.getByRole("textbox", { name: "Other: type your own answer…" });
  await userEvent.click(q2Other);
  await expect.element(composerOption).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("group", { name: "Where should transcripts land?" }))
    .toBeVisible();
});
