import { Link } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  buildQuestionSubmissionAnswers,
  formatUserQuestionSelectionSummary,
  haveQuestionAnswersChanged,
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
  CircleHelpIcon,
  GitBranchIcon,
  RotateCcwIcon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";

import { cn, randomUUID } from "../../lib/utils";
import { orchestrationDispatchCommand } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUserQuestionRecord } from "../../state/userQuestions";
import { textDirection } from "../../textDirection";
import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { QuestionCountdown } from "./QuestionCountdown";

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

function OptionRadioMark({ checked }: { readonly checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background dark:bg-input/32",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-1.5 before:rounded-full before:bg-primary-foreground" />
      ) : null}
    </span>
  );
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

  const [activeIndex, setActiveIndex] = useState(0);
  const [selectedByQuestionId, setSelectedByQuestionId] = useState<
    Record<string, ReadonlyArray<string>>
  >(() => initialQuestionSelections(questions, baselineAnswers));
  const [customTextByQuestionId, setCustomTextByQuestionId] = useState<Record<string, string>>(() =>
    initialQuestionCustomText(questions, baselineAnswers),
  );
  const [previewOptionIndex, setPreviewOptionIndex] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const boundedIndex = Math.min(activeIndex, Math.max(questions.length - 1, 0));
  const activeQuestion = questions[boundedIndex];
  const status: UserQuestionRecord["status"] = record ? record.status : "answered";
  const isOpenOrAssumed =
    status === "pending" ||
    status === "awaiting_user" ||
    status === "unanswered" ||
    status === "assumed";
  const isEditable = isOpenOrAssumed || status === "accepted" || status === "answered";
  const threadRef = threadId ? { environmentId, threadId } : undefined;

  const activeSelected = activeQuestion ? (selectedByQuestionId[activeQuestion.id] ?? []) : [];
  const activeCustomText = activeQuestion ? (customTextByQuestionId[activeQuestion.id] ?? "") : "";
  const hasOptionPreviews =
    activeQuestion?.options.some((option) => Boolean(option.preview?.trim())) ?? false;
  const resolvedPreviewIndex =
    previewOptionIndex !== null &&
    Boolean(activeQuestion?.options[previewOptionIndex]?.preview?.trim())
      ? previewOptionIndex
      : (activeQuestion?.options.findIndex(
            (option) =>
              activeSelected.includes(option.value ?? option.label) &&
              Boolean(option.preview?.trim()),
          ) ?? -1) >= 0
        ? (activeQuestion?.options.findIndex(
            (option) =>
              activeSelected.includes(option.value ?? option.label) &&
              Boolean(option.preview?.trim()),
          ) ?? 0)
        : (activeQuestion?.options.findIndex((option) => Boolean(option.preview?.trim())) ?? -1);
  const activePreviewOption =
    hasOptionPreviews && resolvedPreviewIndex >= 0
      ? activeQuestion?.options[resolvedPreviewIndex]
      : undefined;

  const previousAnswersSource = record
    ? record.answer?.answers
    : target.kind === "native"
      ? target.currentAnswers
      : undefined;
  const submissionAnswers = buildQuestionSubmissionAnswers(
    questions,
    selectedByQuestionId,
    customTextByQuestionId,
    previousAnswersSource,
  );
  const answersChanged = haveQuestionAnswersChanged(
    questions,
    previousAnswersSource,
    submissionAnswers,
  );

  const handleToggleOption = (question: OrchestrationV2UserInputQuestion, optionValue: string) => {
    if (!isEditable || !canOperate || submitting) return;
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
    }
  };

  const runSubmitting = async (action: () => Promise<void>) => {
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
            });
          }
          return;
        }
        toastManager.add({
          type: "success",
          title:
            record.status === "assumed"
              ? gt`Updated assumption and notified thread`
              : record.status === "answered"
                ? gt`Updated answer sent to thread`
                : gt`Answer sent to thread`,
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
          });
        }
        return;
      }
      toastManager.add({
        type: "success",
        title: gt`Updated answer sent to thread`,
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
          });
        }
        return;
      }
      toastManager.add({
        type: "success",
        title: gt`Assumption accepted`,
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
          });
        }
        return;
      }
      toastManager.add({
        type: "success",
        title: gt`Question reopened`,
      });
    });
  };

  const showThreadLink =
    target.kind === "record" && target.showThreadLink !== false && record !== null;

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={questionStatusBadgeVariant(status)} size="sm">
              {questionStatusLabel(status, gt)}
            </Badge>
            {record ? <QuestionCountdown inactiveAt={record.inactiveAt} /> : null}
            <DialogTitle className="min-w-0 flex-1">
              <span className="block truncate">{activeQuestion?.header ?? gt`Question`}</span>
            </DialogTitle>
            {showThreadLink && record ? (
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
              >
                <span className="max-w-44 truncate">{record.threadTitle ?? record.threadId}</span>
                <ArrowUpRightIcon />
              </Button>
            ) : null}
          </div>
          {questions.length > 1 ? (
            <div role="tablist" aria-label={gt`Questions`} className="mt-2 flex flex-wrap gap-1">
              {questions.map((question, index) => {
                const isActive = index === boundedIndex;
                const hasSelection = isQuestionSelectionComplete(
                  question,
                  selectedByQuestionId[question.id],
                  customTextByQuestionId[question.id],
                  previousAnswersSource?.[question.id],
                );
                return (
                  <button
                    key={question.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => {
                      setActiveIndex(index);
                      setPreviewOptionIndex(null);
                    }}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium transition-colors",
                      isActive
                        ? "bg-primary/14 text-foreground ring-1 ring-primary/30"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                    dir={textDirection(question.header)}
                  >
                    {hasSelection ? (
                      <CheckIcon className="size-3 shrink-0 text-primary" aria-hidden />
                    ) : null}
                    <span>{question.header}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
          <DialogDescription className="sr-only">
            {activeQuestion?.question ?? gt`Review or answer this question.`}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            {record?.status === "awaiting_user" ? (
              <div className="rounded-lg border border-warning/30 bg-warning/8 p-3 text-xs">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <CircleHelpIcon className="size-3.5 shrink-0 text-warning" aria-hidden />
                  <span>
                    <T>Agent is waiting for your answer</T>
                  </span>
                </div>
                {record.waitingReason ? (
                  <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                    {record.waitingReason}
                  </p>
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
                <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
                  {record.assumption.reasoning}
                </p>
              </div>
            ) : null}

            {activeQuestion ? (
              <div>
                <ChatMarkdown
                  text={activeQuestion.question}
                  cwd={undefined}
                  threadRef={threadRef}
                  lineBreaks
                  className="text-sm font-medium text-foreground"
                />
                {activeQuestion.body ? (
                  <ChatMarkdown
                    text={activeQuestion.body}
                    cwd={undefined}
                    threadRef={threadRef}
                    lineBreaks
                    className="mt-1.5 text-xs text-muted-foreground"
                  />
                ) : null}

                <div
                  className={cn(
                    "mt-3",
                    hasOptionPreviews &&
                      "grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]",
                  )}
                >
                  <div className="space-y-1">
                    {activeQuestion.options.map((option, index) => {
                      const optionValue = option.value ?? option.label;
                      const isSelected = activeQuestion.multiSelect
                        ? activeSelected.includes(optionValue)
                        : (activeQuestion.allowCustomAnswer === false ||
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
                        <button
                          key={optionValue}
                          type="button"
                          disabled={!isEditable || !canOperate || submitting}
                          onMouseEnter={() => {
                            if (option.preview) setPreviewOptionIndex(index);
                          }}
                          onFocus={() => {
                            if (option.preview) setPreviewOptionIndex(index);
                          }}
                          onClick={() => handleToggleOption(activeQuestion, optionValue)}
                          className={cn(
                            "flex w-full items-start gap-2.5 rounded-md border px-2.5 py-2 text-left transition-colors",
                            isSelected
                              ? "border-primary/40 bg-primary/8 text-foreground"
                              : "border-transparent bg-muted/25 text-foreground/80 hover:bg-muted/45",
                            (!isEditable || !canOperate || submitting) &&
                              "cursor-default opacity-80 hover:bg-muted/25",
                            isEditable && canOperate && !submitting && "cursor-pointer",
                          )}
                        >
                          <span className="flex h-5 shrink-0 items-center">
                            {activeQuestion.multiSelect ? (
                              <CheckboxMark checked={isSelected} />
                            ) : (
                              <OptionRadioMark checked={isSelected} />
                            )}
                          </span>
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className="text-sm font-medium"
                                dir={textDirection(option.label)}
                              >
                                {option.label}
                              </span>
                              {option.recommended ? (
                                <Badge variant="info" size="sm">
                                  {gt`Recommended`}
                                </Badge>
                              ) : null}
                              {wasAssumed ? (
                                <Badge variant="info" size="sm">
                                  {gt`Proceeded with`}
                                </Badge>
                              ) : null}
                              {wasAnswered ? (
                                <Badge variant="success" size="sm">
                                  {gt`Your answer`}
                                </Badge>
                              ) : null}
                            </div>
                            {option.description && option.description !== option.label ? (
                              <div
                                className="text-xs text-muted-foreground"
                                dir={textDirection(option.description)}
                              >
                                {option.description}
                              </div>
                            ) : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {hasOptionPreviews && activePreviewOption?.preview ? (
                    <div className="min-w-0 rounded-md border border-border/70 bg-muted/25 p-3">
                      <div className="mb-1.5 text-2xs font-medium text-muted-foreground">
                        {activePreviewOption.label}
                      </div>
                      <ChatMarkdown
                        text={activePreviewOption.preview}
                        cwd={undefined}
                        threadRef={threadRef}
                        lineBreaks
                        className="text-xs text-foreground/85"
                      />
                    </div>
                  ) : null}
                </div>

                {activeQuestion.allowCustomAnswer !== false && isEditable && canOperate ? (
                  <div className="mt-3 space-y-1">
                    <div className="text-xs font-medium text-muted-foreground">
                      <T>Other (custom answer)</T>
                    </div>
                    <Textarea
                      rows={2}
                      disabled={submitting}
                      value={activeCustomText}
                      placeholder={
                        activeQuestion.multiSelect
                          ? gt`Add a custom answer or extra guidance…`
                          : gt`Type a custom answer or extra guidance…`
                      }
                      onChange={(event) => {
                        const nextValue = event.target.value;
                        setCustomTextByQuestionId((existing) => ({
                          ...existing,
                          [activeQuestion.id]: nextValue,
                        }));
                      }}
                    />
                  </div>
                ) : activeQuestion.allowCustomAnswer !== false &&
                  activeCustomText.trim().length > 0 ? (
                  <div className="mt-3 space-y-1">
                    <div className="text-xs font-medium text-muted-foreground">
                      <T>Other (custom answer)</T>
                    </div>
                    <p
                      className="rounded-md border border-border/70 bg-muted/25 px-3 py-2 whitespace-pre-wrap text-sm text-foreground"
                      dir={textDirection(activeCustomText)}
                    >
                      {activeCustomText}
                    </p>
                  </div>
                ) : null}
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
              <Button
                size="sm"
                disabled={submitting || !canOperate || submissionAnswers === null}
                onClick={() => void handleSubmitAnswer()}
              >
                {record.status === "assumed" ? (
                  <T>Override & send to thread</T>
                ) : (
                  <T>Submit answer</T>
                )}
              </Button>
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
              {isEditable && submissionAnswers !== null ? (
                <Button
                  size="sm"
                  disabled={submitting || !canOperate || (status === "answered" && !answersChanged)}
                  onClick={() => void handleSubmitAnswer()}
                >
                  {status === "accepted" ? (
                    <T>Override & send to thread</T>
                  ) : (
                    <T>Send updated answer</T>
                  )}
                </Button>
              ) : null}
              <Button size="sm" variant={isEditable ? "ghost" : "default"} onClick={onClose}>
                <T>Close</T>
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
