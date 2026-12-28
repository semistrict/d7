import { Link } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatUserQuestionSelectionSummary,
  isUserQuestionAttentionStatus,
} from "@t3tools/client-runtime/user-question";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type {
  UserQuestionAnswersRecord,
  UserQuestionRecord,
} from "@t3tools/contracts/userQuestion";
import { T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  CircleHelpIcon,
  GitBranchIcon,
  RotateCcwIcon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAllUserQuestions, type ScopedUserQuestion } from "../../state/userQuestions";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import ChatMarkdown from "../ChatMarkdown";
import { QuestionCountdown } from "../chat/QuestionCountdown";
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
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

function statusLabel(status: UserQuestionRecord["status"], gt: ReturnType<typeof useGT>): string {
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

function statusBadgeVariant(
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

function QuestionStatusIcon({ status }: { readonly status: UserQuestionRecord["status"] }) {
  switch (status) {
    case "pending":
    case "awaiting_user":
    case "unanswered":
      return <CircleHelpIcon className="size-3.5 shrink-0 text-warning" aria-hidden />;
    case "assumed":
      return <GitBranchIcon className="size-3.5 shrink-0 text-info" aria-hidden />;
    case "accepted":
    case "answered":
      return <CheckCircle2Icon className="size-3.5 shrink-0 text-success" aria-hidden />;
    case "dismissed":
      return <XCircleIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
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

function selectionIncludes(
  value: string | ReadonlyArray<string> | undefined,
  optionLabel: string,
): boolean {
  if (value === undefined) return false;
  if (Array.isArray(value)) return value.includes(optionLabel);
  return value === optionLabel;
}

function initialSelectionsForRecord(
  record: UserQuestionRecord,
): Record<string, ReadonlyArray<string>> {
  const source = record.answer?.answers ?? record.assumption?.selections ?? {};
  const result: Record<string, ReadonlyArray<string>> = {};
  for (const question of record.questions) {
    const raw = source[question.id];
    const optionLabels = new Set(question.options.map((option) => option.value ?? option.label));
    if (Array.isArray(raw)) {
      result[question.id] = raw.filter((item) => optionLabels.has(item));
    } else if (typeof raw === "string" && optionLabels.has(raw)) {
      result[question.id] = [raw];
    } else {
      result[question.id] = [];
    }
  }
  return result;
}

function initialCustomTextForRecord(record: UserQuestionRecord): Record<string, string> {
  const source = record.answer?.answers ?? record.assumption?.selections ?? {};
  const result: Record<string, string> = {};
  for (const question of record.questions) {
    const raw = source[question.id];
    const optionLabels = new Set(question.options.map((option) => option.value ?? option.label));
    if (typeof raw === "string" && raw.trim().length > 0 && !optionLabels.has(raw)) {
      result[question.id] = raw;
    } else if (Array.isArray(raw)) {
      const extras = raw.filter((item) => !optionLabels.has(item));
      if (extras.length > 0) result[question.id] = extras.join(", ");
    }
  }
  return result;
}

function buildSubmissionAnswers(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  selectedByQuestionId: Record<string, ReadonlyArray<string>>,
  customTextByQuestionId: Record<string, string>,
): UserQuestionAnswersRecord | null {
  const answers: Record<string, string | Array<string>> = {};
  for (const question of questions) {
    const selected = selectedByQuestionId[question.id] ?? [];
    const custom = (customTextByQuestionId[question.id] ?? "").trim();
    if (question.multiSelect) {
      const combined = custom.length > 0 ? [...selected, custom] : [...selected];
      if (combined.length > 0) answers[question.id] = combined;
    } else if (custom.length > 0) {
      answers[question.id] = custom;
    } else if (selected[0] !== undefined) {
      answers[question.id] = selected[0];
    }
  }
  return Object.keys(answers).length > 0 ? answers : null;
}

function UserQuestionDetailDialog({
  entry,
  onClose,
}: {
  readonly entry: ScopedUserQuestion;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { environmentId, question: record } = entry;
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

  const [activeIndex, setActiveIndex] = useState(0);
  const [selectedByQuestionId, setSelectedByQuestionId] = useState<
    Record<string, ReadonlyArray<string>>
  >(() => initialSelectionsForRecord(record));
  const [customTextByQuestionId, setCustomTextByQuestionId] = useState<Record<string, string>>(() =>
    initialCustomTextForRecord(record),
  );
  const [previewOptionIndex, setPreviewOptionIndex] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const boundedIndex = Math.min(activeIndex, Math.max(record.questions.length - 1, 0));
  const activeQuestion = record.questions[boundedIndex];
  const isOpenOrAssumed =
    record.status === "pending" ||
    record.status === "awaiting_user" ||
    record.status === "unanswered" ||
    record.status === "assumed";
  const isEditable =
    isOpenOrAssumed || record.status === "accepted" || record.status === "answered";
  const threadRef = { environmentId, threadId: record.threadId };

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

  const submissionAnswers = buildSubmissionAnswers(
    record.questions,
    selectedByQuestionId,
    customTextByQuestionId,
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
            : gt`Answer sent to thread`,
      });
      onClose();
    });
  };

  const handleAcceptAssumption = async () => {
    if (submitting || !canOperate) return;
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
    if (submitting || !canOperate) return;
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
    if (submitting || !canOperate) return;
    await runSubmitting(async () => {
      const result = await reopenUserQuestion({
        environmentId,
        input: { questionId: record.id },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not reopen question`,
          description: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={statusBadgeVariant(record.status)} size="sm">
              {statusLabel(record.status, gt)}
            </Badge>
            <QuestionCountdown inactiveAt={record.inactiveAt} />
            <DialogTitle className="min-w-0 flex-1">
              <span className="block truncate">{activeQuestion?.header ?? gt`Question`}</span>
            </DialogTitle>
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
                    if (isMobile) setOpenMobile(false);
                    onClose();
                  }}
                />
              }
            >
              <span className="max-w-44 truncate">{record.threadTitle ?? record.threadId}</span>
              <ArrowUpRightIcon />
            </Button>
          </div>
          {record.questions.length > 1 ? (
            <div role="tablist" aria-label={gt`Questions`} className="mt-2 flex flex-wrap gap-1">
              {record.questions.map((question, index) => {
                const isActive = index === boundedIndex;
                const hasSelection =
                  (selectedByQuestionId[question.id]?.length ?? 0) > 0 ||
                  (customTextByQuestionId[question.id]?.trim().length ?? 0) > 0;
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
            {record.status === "awaiting_user" ? (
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
            {record.assumption !== null ? (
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
                      const isSelected =
                        activeCustomText.trim().length === 0 &&
                        activeSelected.includes(optionValue);
                      const wasAssumed = selectionIncludes(
                        record.assumption?.selections[activeQuestion.id],
                        optionValue,
                      );
                      const wasAnswered = selectionIncludes(
                        record.answer?.answers[activeQuestion.id],
                        optionValue,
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

                {isEditable && canOperate ? (
                  <div className="mt-3 space-y-1">
                    <div className="text-xs font-medium text-muted-foreground">
                      <T>Other (custom answer)</T>
                    </div>
                    <Textarea
                      rows={2}
                      disabled={submitting}
                      value={activeCustomText}
                      placeholder={gt`Type a custom answer or extra guidance…`}
                      onChange={(event) => {
                        const nextValue = event.target.value;
                        setCustomTextByQuestionId((existing) => ({
                          ...existing,
                          [activeQuestion.id]: nextValue,
                        }));
                      }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter>
          {isOpenOrAssumed ? (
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
              <Button
                variant="outline"
                size="sm"
                disabled={submitting || !canOperate}
                onClick={() => void handleReopen()}
              >
                <RotateCcwIcon />
                <T>Reopen</T>
              </Button>
              {isEditable && submissionAnswers !== null ? (
                <Button
                  size="sm"
                  disabled={submitting || !canOperate}
                  onClick={() => void handleSubmitAnswer()}
                >
                  <T>Override & send to thread</T>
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

export function SidebarQuestionsSection() {
  const gt = useGT();
  const allQuestions = useAllUserQuestions();
  const [collapsed, setCollapsed] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  const [selectedQuestionKey, setSelectedQuestionKey] = useState<string | null>(null);

  if (allQuestions.length === 0) return null;

  const attentionQuestions = allQuestions.filter((entry) =>
    isUserQuestionAttentionStatus(entry.question.status),
  );
  const visibleQuestions = showResolved ? allQuestions : attentionQuestions;
  const shownQuestions = visibleQuestions.slice(0, 12);
  const selectedEntry =
    selectedQuestionKey === null
      ? null
      : (allQuestions.find(
          (entry) => `${entry.environmentId}:${entry.question.id}` === selectedQuestionKey,
        ) ?? null);

  return (
    <>
      <SidebarGroup className="shrink-0" data-sidebar-questions-section="true">
        <div className="flex items-center justify-between gap-1 px-2 pb-1">
          <button
            type="button"
            onClick={() => setCollapsed((value) => !value)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-2xs font-semibold tracking-wider text-sidebar-muted-foreground uppercase hover:text-sidebar-foreground"
          >
            <ChevronDownIcon
              className={cn("size-3 shrink-0 transition-transform", collapsed && "-rotate-90")}
              aria-hidden
            />
            <span className="truncate">
              <T>Questions</T>
            </span>
            {!showResolved && shownQuestions.length > 0 ? (
              <Badge variant="warning" size="sm">
                {shownQuestions.length}
              </Badge>
            ) : (
              <span className="text-3xs tabular-nums text-muted-foreground">
                {shownQuestions.length}
              </span>
            )}
          </button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setShowResolved((value) => !value)}
            aria-label={showResolved ? gt`Show open questions only` : gt`Show all questions`}
          >
            {showResolved ? <T>Open</T> : <T>All</T>}
          </Button>
        </div>

        {!collapsed ? (
          <SidebarMenu>
            {shownQuestions.length === 0 ? (
              <SidebarMenuItem>
                <p className="px-2 py-1 text-xs text-sidebar-muted-foreground">
                  <T>All questions reviewed.</T>
                </p>
              </SidebarMenuItem>
            ) : (
              shownQuestions.map((entry) => {
                const { environmentId, question: record } = entry;
                const firstQuestion = record.questions[0];
                const key = `${environmentId}:${record.id}`;
                const assumedSummary =
                  record.status === "assumed" && firstQuestion && record.assumption
                    ? formatUserQuestionSelectionSummary(
                        record.assumption.selections[firstQuestion.id],
                      )
                    : "";
                return (
                  <SidebarMenuItem key={key}>
                    <SidebarMenuButton
                      size="sm"
                      className="h-auto items-start"
                      onClick={() => setSelectedQuestionKey(key)}
                    >
                      <span className="mt-1 shrink-0">
                        <QuestionStatusIcon status={record.status} />
                      </span>
                      <div className="min-w-0 flex-1 py-0.5">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="min-w-0 flex-1 truncate text-xs font-medium text-sidebar-foreground"
                            dir={textDirection(firstQuestion?.header ?? "")}
                          >
                            {firstQuestion?.header ?? gt`Question`}
                          </span>
                          <QuestionCountdown
                            inactiveAt={record.status === "pending" ? record.inactiveAt : null}
                            className="px-0 py-0 text-3xs"
                          />
                          {record.questions.length > 1 ? (
                            <span className="shrink-0 text-3xs tabular-nums text-muted-foreground">
                              {record.questions.length}
                            </span>
                          ) : null}
                        </div>
                        <div
                          className="truncate text-2xs text-sidebar-muted-foreground"
                          dir={textDirection(firstQuestion?.question ?? "")}
                        >
                          {firstQuestion?.question}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1 truncate text-3xs text-muted-foreground">
                          <span className="truncate">{record.threadTitle ?? record.threadId}</span>
                          {assumedSummary ? (
                            <>
                              <span>·</span>
                              <span className="truncate text-info">
                                {gt`Assumed: ${{ choice: assumedSummary }}`}
                              </span>
                            </>
                          ) : null}
                        </div>
                      </div>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })
            )}
          </SidebarMenu>
        ) : null}
      </SidebarGroup>

      {selectedEntry !== null ? (
        <UserQuestionDetailDialog
          key={`${selectedEntry.environmentId}:${selectedEntry.question.id}`}
          entry={selectedEntry}
          onClose={() => setSelectedQuestionKey(null)}
        />
      ) : null}
    </>
  );
}
