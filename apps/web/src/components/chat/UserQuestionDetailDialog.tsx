import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { Link } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveUserQuestionStepProgress,
  formatUserQuestionSelectionSummary,
  initialQuestionCustomText,
  initialQuestionSelections,
  isQuestionSelectionComplete,
  questionSelectionIncludes,
} from "@t3tools/client-runtime/user-question";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type {
  UserQuestionAnswersRecord,
  UserQuestionRecord,
} from "@t3tools/contracts/userQuestion";
import {
  buildUserQuestionFollowUpMessageId,
  formatUserQuestionFollowUpMessage,
} from "@t3tools/shared/questionAnswers";
import { T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronLeftIcon,
  CircleHelpIcon,
  GitBranchIcon,
  RotateCcwIcon,
  XCircleIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { RichText } from "../RichText";
import { cn, randomUUID } from "../../lib/utils";
import { orchestrationDispatchCommand } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUserQuestionRecord } from "../../state/userQuestions";
import { markdownFieldsDirection } from "../../textDirection";
import { Badge } from "../ui/badge";
import { ThreadLink } from "../entityLinks/EntityLink";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { QuestionCountdown } from "./QuestionCountdown";
import {
  QuestionOptionRow,
  QuestionOtherInlineRow,
  QuestionPromptText,
  QuestionTabList,
} from "./UserQuestionPromptParts";

export type QuestionDialogTarget =
  | {
      readonly kind: "record";
      readonly environmentId: EnvironmentId;
      readonly question: UserQuestionRecord;
      readonly showThreadLink?: boolean;
    }
  | {
      readonly kind: "native";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
      readonly currentAnswers: UserQuestionAnswersRecord;
    };

export function questionStatusLabel(
  status: UserQuestionRecord["status"],
  gt: ReturnType<typeof useGT>,
): string {
  switch (status) {
    case "pending":
      return gt`Waiting`;
    case "awaiting_user":
      return gt`Needs answer`;
    case "unanswered":
      return gt`Unanswered`;
    case "assumed":
      return gt`Assumed`;
    case "accepted":
      return gt`Accepted`;
    case "answered":
      return gt`Answered`;
    case "dismissed":
      return gt`Dismissed`;
  }
}

export function questionStatusBadgeVariant(
  status: UserQuestionRecord["status"],
): "warning" | "info" | "success" | "secondary" {
  switch (status) {
    case "pending":
    case "awaiting_user":
    case "unanswered":
      return "warning";
    case "assumed":
      return "info";
    case "accepted":
    case "answered":
      return "success";
    case "dismissed":
      return "secondary";
  }
}

export function QuestionStatusIcon({
  status,
  className,
}: {
  readonly status: UserQuestionRecord["status"];
  readonly className?: string;
}) {
  switch (status) {
    case "pending":
    case "awaiting_user":
    case "unanswered":
      return (
        <CircleHelpIcon className={cn("size-3.5 shrink-0 text-warning", className)} aria-hidden />
      );
    case "assumed":
      return <GitBranchIcon className={cn("size-3.5 shrink-0 text-info", className)} aria-hidden />;
    case "accepted":
    case "answered":
      return (
        <CheckCircle2Icon className={cn("size-3.5 shrink-0 text-success", className)} aria-hidden />
      );
    case "dismissed":
      return (
        <XCircleIcon
          className={cn("size-3.5 shrink-0 text-muted-foreground", className)}
          aria-hidden
        />
      );
  }
}

export function UserQuestionDetailDialog({
  target,
  onClose,
  onNavigateThread,
}: {
  readonly target: QuestionDialogTarget;
  readonly onClose: () => void;
  readonly onNavigateThread?: () => void;
}) {
  const gt = useGT();
  const environmentId = target.environmentId;
  const liveRecord = useUserQuestionRecord(
    environmentId,
    target.kind === "record" ? target.question.id : null,
  );
  const record = target.kind === "record" ? (liveRecord ?? target.question) : null;
  const questions = record ? record.questions : target.kind === "native" ? target.questions : [];
  const threadId = record ? record.threadId : target.kind === "native" ? target.threadId : null;
  const baselineAnswers = record
    ? (record.answer?.answers ?? record.assumption?.selections)
    : target.kind === "native"
      ? target.currentAnswers
      : undefined;

  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const answerUserQuestion = useAtomCommand(serverEnvironment.answerUserQuestion, {
    reportFailure: false,
  });
  const acceptUserQuestionAssumption = useAtomCommand(
    serverEnvironment.acceptUserQuestionAssumption,
    { reportFailure: false },
  );
  const dismissUserQuestion = useAtomCommand(serverEnvironment.dismissUserQuestion, {
    reportFailure: false,
  });
  const reopenUserQuestion = useAtomCommand(serverEnvironment.reopenUserQuestion, {
    reportFailure: false,
  });
  const dispatchCommand = useAtomCommand(orchestrationDispatchCommand, {
    reportFailure: false,
  });

  const questionTextId = useId();
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [selectedByQuestionId, setSelectedByQuestionId] = useState<
    Record<string, ReadonlyArray<string>>
  >(() => initialQuestionSelections(questions, baselineAnswers));
  const [customTextByQuestionId, setCustomTextByQuestionId] = useState<Record<string, string>>(() =>
    initialQuestionCustomText(questions, baselineAnswers),
  );
  const [otherFocusedQuestionId, setOtherFocusedQuestionId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const status: UserQuestionRecord["status"] = record ? record.status : "answered";
  const isOpenUnanswered =
    status === "pending" || status === "awaiting_user" || status === "unanswered";
  const isOpenOrAssumed = isOpenUnanswered || status === "assumed";
  const isEditable = isOpenOrAssumed || status === "accepted" || status === "answered";
  const inputsDisabled = !isEditable || !canOperate || submitting;
  const threadRef = threadId ? { environmentId, threadId } : undefined;
  const threadLink = threadRef
    ? formatThreadLink(threadRef, record?.threadTitle ?? undefined)
    : gt`a thread`;

  const previousAnswersSource = record
    ? record.answer?.answers
    : target.kind === "native"
      ? target.currentAnswers
      : undefined;

  const progress = deriveUserQuestionStepProgress({
    questions,
    selectedByQuestionId,
    customTextByQuestionId,
    activeIndex,
    baselineAnswers: previousAnswersSource,
  });
  const activeQuestion = progress.activeQuestion;
  const activeSelected = activeQuestion ? (selectedByQuestionId[activeQuestion.id] ?? []) : [];
  const activeCustomText = activeQuestion ? (customTextByQuestionId[activeQuestion.id] ?? "") : "";
  const activeOtherFocused =
    activeQuestion !== null && otherFocusedQuestionId === activeQuestion.id;
  const { submissionAnswers, answersChanged, isLastQuestion, canAdvance } = progress;

  const clearAutoAdvance = () => {
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the single-select auto-advance timer when the active question changes, inputs disable, or the dialog unmounts
  useEffect(() => {
    const clear = () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
        autoAdvanceTimerRef.current = null;
      }
    };
    if (inputsDisabled || activeQuestion?.id === undefined) clear();
    return clear;
  }, [activeQuestion?.id, inputsDisabled]);

  const handleSelectQuestionIndex = (nextIndex: number) => {
    clearAutoAdvance();
    setOtherFocusedQuestionId(null);
    setActiveIndex(Math.min(Math.max(nextIndex, 0), Math.max(questions.length - 1, 0)));
  };

  const handleAdvanceQuestion = () => {
    clearAutoAdvance();
    if (!canAdvance || isLastQuestion) return;
    setOtherFocusedQuestionId(null);
    setActiveIndex(progress.questionIndex + 1);
  };

  const handlePreviousQuestion = () => {
    clearAutoAdvance();
    if (progress.questionIndex <= 0) return;
    setOtherFocusedQuestionId(null);
    setActiveIndex(progress.questionIndex - 1);
  };

  const handleToggleOption = (question: OrchestrationV2UserInputQuestion, optionValue: string) => {
    if (inputsDisabled) return;
    clearAutoAdvance();
    setOtherFocusedQuestionId(null);
    setSelectedByQuestionId((existing) => {
      const current = existing[question.id] ?? [];
      if (question.multiSelect) {
        const next = current.includes(optionValue)
          ? current.filter((item) => item !== optionValue)
          : [...current, optionValue];
        return { ...existing, [question.id]: next };
      }
      return { ...existing, [question.id]: [optionValue] };
    });
    if (!question.multiSelect) {
      setCustomTextByQuestionId((existing) => ({ ...existing, [question.id]: "" }));
      if (isOpenUnanswered && !isLastQuestion) {
        const nextIndex = progress.questionIndex + 1;
        autoAdvanceTimerRef.current = window.setTimeout(() => {
          autoAdvanceTimerRef.current = null;
          setActiveIndex(nextIndex);
        }, 200);
      }
    }
  };

  const handleChangeCustomText = (
    question: OrchestrationV2UserInputQuestion,
    nextValue: string,
  ) => {
    if (inputsDisabled) return;
    clearAutoAdvance();
    setCustomTextByQuestionId((existing) => ({
      ...existing,
      [question.id]: nextValue,
    }));
    if (!question.multiSelect && nextValue.trim().length > 0) {
      setSelectedByQuestionId((existing) => ({ ...existing, [question.id]: [] }));
    }
  };

  const runSubmitting = async (action: () => Promise<void>) => {
    clearAutoAdvance();
    setSubmitting(true);
    await action().finally(() => {
      setSubmitting(false);
    });
  };

  const handleSubmitAnswer = async () => {
    if (!submissionAnswers || submitting || !canOperate) return;
    await runSubmitting(async () => {
      if (record !== null) {
        const result = await answerUserQuestion({
          environmentId,
          input: { questionId: record.id, answers: submissionAnswers },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add({
              type: "error",
              title: gt`Could not submit answer`,
              description: error instanceof Error ? error.message : String(error),
              data: { about: threadLink },
            });
          }
          return;
        }
        toastManager.add({
          type: "success",
          title:
            record.status === "assumed"
              ? gt`Updated assumption and notified ${{ thread: threadLink }}`
              : record.status === "answered"
                ? gt`Updated answer sent to ${{ thread: threadLink }}`
                : gt`Answer sent to ${{ thread: threadLink }}`,
        });
        onClose();
        return;
      }

      if (target.kind !== "native") return;
      const text = formatUserQuestionFollowUpMessage({
        questions: target.questions,
        answers: submissionAnswers,
        previousAnswers:
          Object.keys(target.currentAnswers).length > 0 ? target.currentAnswers : null,
      });
      const id = randomUUID();
      const result = await dispatchCommand({
        environmentId,
        input: {
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:user-question-followup:${id}`),
          threadId: target.threadId,
          messageId: buildUserQuestionFollowUpMessageId(null, id),
          text,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "queue_after_active" },
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: gt`Could not submit answer`,
            description: error instanceof Error ? error.message : String(error),
            data: { about: threadLink },
          });
        }
        return;
      }
      toastManager.add({
        type: "success",
        title: gt`Updated answer sent to ${{ thread: threadLink }}`,
      });
      onClose();
    });
  };

  const handleAcceptAssumption = async () => {
    if (!record || submitting || !canOperate) return;
    await runSubmitting(async () => {
      const result = await acceptUserQuestionAssumption({
        environmentId,
        input: { questionId: record.id },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: gt`Could not accept assumption`,
            description: error instanceof Error ? error.message : String(error),
            data: { about: threadLink },
          });
        }
        return;
      }
      toastManager.add({
        type: "success",
        title: gt`Assumption accepted`,
        data: { about: threadLink },
      });
      onClose();
    });
  };

  const handleDismiss = async () => {
    if (!record || submitting || !canOperate) return;
    await runSubmitting(async () => {
      const result = await dismissUserQuestion({
        environmentId,
        input: { questionId: record.id },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: gt`Could not dismiss question`,
            description: error instanceof Error ? error.message : String(error),
            data: { about: threadLink },
          });
        }
        return;
      }
      onClose();
    });
  };

  const handleReopen = async () => {
    if (!record || submitting || !canOperate) return;
    await runSubmitting(async () => {
      const result = await reopenUserQuestion({
        environmentId,
        input: { questionId: record.id },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: gt`Could not reopen question`,
            description: error instanceof Error ? error.message : String(error),
            data: { about: threadLink },
          });
        }
        return;
      }
      toastManager.add({
        type: "success",
        title: gt`Question reopened`,
        data: { about: threadLink },
      });
    });
  };

  const showThreadLink =
    target.kind === "record" && target.showThreadLink !== false && record !== null;
  const promptDirection = markdownFieldsDirection(
    questions.flatMap((question) => [
      question.header,
      question.question,
      question.body ?? "",
      ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
    ]),
  );
  const questionTextAlign = promptDirection === "rtl" ? "text-right" : "text-left";
  const canGoPrevious = questions.length > 1 && progress.questionIndex > 0;
  const primaryStepsNext =
    questions.length > 1 && !isLastQuestion && (isOpenUnanswered || submissionAnswers === null);
  const submitDisabled =
    submitting ||
    !canOperate ||
    submissionAnswers === null ||
    (status === "answered" && !answersChanged);

  const handleEnterFromOther = () => {
    if (primaryStepsNext) {
      handleAdvanceQuestion();
    } else if (!submitDisabled) {
      void handleSubmitAnswer();
    }
  };

  const submitLabel =
    record?.status === "assumed" || status === "accepted" ? (
      <T>Override & send to thread</T>
    ) : !isOpenOrAssumed ? (
      <T>Send updated answer</T>
    ) : questions.length > 1 ? (
      gt`Submit answers`
    ) : (
      gt`Submit answer`
    );

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2 pe-8">
            <Badge variant={questionStatusBadgeVariant(status)} size="sm">
              {questionStatusLabel(status, gt)}
            </Badge>
            {record ? <QuestionCountdown inactiveAt={record.inactiveAt} /> : null}
            <DialogTitle className="min-w-0 flex-1">
              <span className="block truncate">{activeQuestion?.header ?? gt`Question`}</span>
            </DialogTitle>
            {showThreadLink && record ? (
              <ThreadLink
                environmentId={environmentId}
                threadId={record.threadId}
                title={record.threadTitle}
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    render={
                      <Link
                        to="/$environmentId/$threadId"
                        params={{
                          environmentId: String(environmentId),
                          threadId: String(record.threadId),
                        }}
                        onClick={() => {
                          onNavigateThread?.();
                          onClose();
                        }}
                      />
                    }
                  />
                }
              >
                <span className="max-w-44 truncate">{record.threadTitle ?? record.threadId}</span>
                <ArrowUpRightIcon />
              </ThreadLink>
            ) : null}
          </div>
          {questions.length > 1 ? (
            <div className="mt-1 flex items-center justify-between gap-2">
              <QuestionTabList
                items={questions.map((question) => ({
                  id: question.id,
                  header: question.header,
                  answered: isQuestionSelectionComplete(
                    question,
                    selectedByQuestionId[question.id],
                    customTextByQuestionId[question.id],
                    previousAnswersSource?.[question.id],
                  ),
                }))}
                activeIndex={progress.questionIndex}
                onSelectIndex={handleSelectQuestionIndex}
              />
              <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                {progress.questionIndex + 1}/{questions.length}
              </span>
            </div>
          ) : null}
          <DialogDescription className="sr-only">
            {activeQuestion?.question ?? gt`Review or answer this question.`}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4" dir={promptDirection}>
            {record?.status === "awaiting_user" ? (
              <div className="rounded-lg border border-warning/30 bg-warning/8 p-3 text-xs">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <CircleHelpIcon className="size-3.5 shrink-0 text-warning" aria-hidden />
                  <span>
                    <T>Agent is waiting for your answer</T>
                  </span>
                </div>
                {record.waitingReason ? (
                  <RichText text={record.waitingReason} className="mt-1 text-muted-foreground" />
                ) : null}
              </div>
            ) : null}
            {record !== null && record.assumption !== null ? (
              <div className="rounded-lg border border-info/30 bg-info/6 p-3 text-xs">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <GitBranchIcon className="size-3.5 shrink-0 text-info" aria-hidden />
                  <span>
                    <T>Agent proceeded with assumption</T>
                  </span>
                </div>
                {activeQuestion ? (
                  <div className="mt-1 font-medium text-foreground/90">
                    {formatUserQuestionSelectionSummary(
                      record.assumption.selections[activeQuestion.id],
                    ) || gt`Custom assumption`}
                  </div>
                ) : null}
                <RichText
                  text={record.assumption.reasoning}
                  className="mt-1 text-muted-foreground"
                />
              </div>
            ) : null}

            {activeQuestion ? (
              <div>
                <div id={questionTextId}>
                  <QuestionPromptText
                    question={activeQuestion.question}
                    body={activeQuestion.body}
                    cwd={undefined}
                    threadRef={threadRef}
                    textAlignClassName={questionTextAlign}
                  />
                </div>

                <div
                  role="group"
                  aria-labelledby={questionTextId}
                  className="-ms-2 mt-2 sm:-ms-1.5"
                >
                  {activeQuestion.options.map((option) => {
                    const optionValue = option.value ?? option.label;
                    const isSelected = activeQuestion.multiSelect
                      ? activeSelected.includes(optionValue)
                      : !activeOtherFocused &&
                        (activeQuestion.allowCustomAnswer === false ||
                          activeCustomText.trim().length === 0) &&
                        activeSelected.includes(optionValue);
                    const wasAssumed = questionSelectionIncludes(
                      record?.assumption?.selections[activeQuestion.id],
                      optionValue,
                      option.label,
                    );
                    const wasAnswered = questionSelectionIncludes(
                      previousAnswersSource?.[activeQuestion.id],
                      optionValue,
                      option.label,
                    );
                    return (
                      <QuestionOptionRow
                        key={`${activeQuestion.id}:${optionValue}`}
                        option={option}
                        multiSelect={Boolean(activeQuestion.multiSelect)}
                        selected={isSelected}
                        disabled={submitting}
                        readOnly={!isEditable || !canOperate}
                        textAlignClassName={questionTextAlign}
                        wasAssumed={wasAssumed}
                        wasAnswered={wasAnswered}
                        cwd={undefined}
                        threadRef={threadRef}
                        onSelect={() => handleToggleOption(activeQuestion, optionValue)}
                      />
                    );
                  })}

                  {activeQuestion.allowCustomAnswer !== false ? (
                    <QuestionOtherInlineRow
                      key={activeQuestion.id}
                      multiSelect={Boolean(activeQuestion.multiSelect)}
                      hasOptions={activeQuestion.options.length > 0}
                      value={activeCustomText}
                      editable={isEditable && canOperate}
                      disabled={submitting}
                      textAlignClassName={questionTextAlign}
                      onChange={(nextValue) => handleChangeCustomText(activeQuestion, nextValue)}
                      onFocusChange={(focused) => {
                        if (focused) {
                          clearAutoAdvance();
                          setOtherFocusedQuestionId(activeQuestion.id);
                        } else {
                          setOtherFocusedQuestionId((current) =>
                            current === activeQuestion.id ? null : current,
                          );
                        }
                      }}
                      onEnterSubmit={handleEnterFromOther}
                    />
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter>
          {isOpenOrAssumed && record !== null ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={submitting || !canOperate}
                onClick={() => void handleDismiss()}
              >
                <T>Dismiss</T>
              </Button>
              {record.status === "assumed" ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={submitting || !canOperate}
                  onClick={() => void handleAcceptAssumption()}
                >
                  <CheckIcon />
                  <T>Accept assumption</T>
                </Button>
              ) : null}
              <div className="flex items-center gap-2 sm:contents">
                {canGoPrevious ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={submitting}
                    onClick={handlePreviousQuestion}
                  >
                    <ChevronLeftIcon className="size-3.5 sm:hidden" aria-hidden />
                    <span>{gt({
                      context: "button that goes to the previous question",
                    })`Previous`}</span>
                  </Button>
                ) : null}
                {primaryStepsNext ? (
                  <Button
                    size="sm"
                    className="flex-1 sm:flex-none"
                    disabled={submitting || !canOperate || !canAdvance}
                    onClick={handleAdvanceQuestion}
                  >
                    {gt`Next question`}
                  </Button>
                ) : (
                  <>
                    {questions.length > 1 && !isLastQuestion ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={submitting || !canAdvance}
                        onClick={handleAdvanceQuestion}
                      >
                        {gt`Next question`}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      className="flex-1 sm:flex-none"
                      disabled={submitDisabled}
                      onClick={() => void handleSubmitAnswer()}
                    >
                      {submitLabel}
                    </Button>
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              {record !== null ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={submitting || !canOperate}
                  onClick={() => void handleReopen()}
                >
                  <RotateCcwIcon />
                  <T>Reopen</T>
                </Button>
              ) : null}
              <Button size="sm" variant={isEditable ? "ghost" : "default"} onClick={onClose}>
                <T>Close</T>
              </Button>
              {isEditable ? (
                <div className="flex items-center gap-2 sm:contents">
                  {canGoPrevious ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={submitting}
                      onClick={handlePreviousQuestion}
                    >
                      <ChevronLeftIcon className="size-3.5 sm:hidden" aria-hidden />
                      <span>
                        {gt({ context: "button that goes to the previous question" })`Previous`}
                      </span>
                    </Button>
                  ) : null}
                  {primaryStepsNext ? (
                    <Button
                      size="sm"
                      className="flex-1 sm:flex-none"
                      disabled={submitting || !canOperate || !canAdvance}
                      onClick={handleAdvanceQuestion}
                    >
                      {gt`Next question`}
                    </Button>
                  ) : submissionAnswers !== null ? (
                    <>
                      {questions.length > 1 && !isLastQuestion ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={submitting || !canAdvance}
                          onClick={handleAdvanceQuestion}
                        >
                          {gt`Next question`}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        className="flex-1 sm:flex-none"
                        disabled={submitDisabled}
                        onClick={() => void handleSubmitAnswer()}
                      >
                        {submitLabel}
                      </Button>
                    </>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
