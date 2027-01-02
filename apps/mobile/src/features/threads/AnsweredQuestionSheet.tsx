import { useAtomValue } from "@effect/atom-react";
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
  type AnsweredQuestionEntry,
  type AnsweredQuestionPresentation,
} from "@t3tools/client-runtime/user-question";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  type EnvironmentId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type {
  UserQuestionAnswersRecord,
  UserQuestionId,
  UserQuestionRecord,
} from "@t3tools/contracts/userQuestion";
import {
  buildUserQuestionFollowUpMessageId,
  formatUserQuestionFollowUpMessage,
} from "@t3tools/shared/questionAnswers";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { Image } from "expo-image";
import { part, plural, T, useGT } from "gt-react-native";
import { createContext, useEffect, useRef, useState } from "react";
import { Alert, Pressable, TextInput, View, type TextInputInstance } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { RadioIndicator } from "../../components/ui/RadioIndicator";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { assetImageSource } from "../../lib/assetImageSource";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useAssetUrl } from "../../state/assets";
import { QuestionText } from "./PendingUserInputCard";
import { orchestrationDispatchCommand } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

export type MobileQuestionSheetTarget =
  | {
      readonly kind: "record";
      readonly environmentId: EnvironmentId;
      readonly question: UserQuestionRecord;
    }
  | {
      readonly kind: "native";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
      readonly currentAnswers: UserQuestionAnswersRecord;
    };

export interface MobileAnsweredQuestionContextValue {
  readonly threadUserQuestions: ReadonlyArray<UserQuestionRecord>;
  readonly userInputItemsByRequestId: ReadonlyMap<
    RuntimeRequestId,
    Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>
  >;
  readonly openQuestionSheet: (target: MobileQuestionSheetTarget) => void;
}

export const MobileAnsweredQuestionContext =
  createContext<MobileAnsweredQuestionContextValue | null>(null);

const EMPTY_USER_QUESTIONS: ReadonlyArray<UserQuestionRecord> = [];

const threadUserQuestionsAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyArray<UserQuestionRecord> => {
    const separator = key.indexOf("\0");
    if (separator === -1) return EMPTY_USER_QUESTIONS;
    const environmentId = key.slice(0, separator) as EnvironmentId;
    const threadId = key.slice(separator + 1) as ThreadId;
    const result = get(serverEnvironment.userQuestionsLive({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(result)) return EMPTY_USER_QUESTIONS;
    const matching = result.value.filter((question) => question.threadId === threadId);
    return matching.length === 0 ? EMPTY_USER_QUESTIONS : matching;
  }),
);

export function useMobileThreadUserQuestions(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<UserQuestionRecord> {
  return useAtomValue(threadUserQuestionsAtom(`${environmentId}\0${threadId}`));
}

const NO_QUESTION_ATOM = Atom.make<UserQuestionRecord | null>(null);

const userQuestionRecordAtom = Atom.family((key: string) =>
  Atom.make((get): UserQuestionRecord | null => {
    const separator = key.indexOf("\0");
    if (separator === -1) return null;
    const environmentId = key.slice(0, separator) as EnvironmentId;
    const questionId = key.slice(separator + 1) as UserQuestionId;
    const result = get(serverEnvironment.userQuestionsLive({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(result)) return null;
    return result.value.find((question) => question.id === questionId) ?? null;
  }),
);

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

function cardTitle(
  presentation: AnsweredQuestionPresentation,
  gt: ReturnType<typeof useGT>,
): string {
  const count = presentation.entries.length;
  if (presentation.kind === "overturned") {
    return gt`Updated assumption`;
  }
  if (presentation.kind === "updated") {
    return gt`${plural(
      { count },
      {
        one: "Updated answer",
        other: part`Updated ${{ count }} answers`,
      },
    )}`;
  }
  return gt`${plural(
    { count },
    {
      one: "Answered question",
      other: part`Answered ${{ count }} questions`,
    },
  )}`;
}

function AnswerAttachmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: AnsweredQuestionEntry["attachments"][number];
}) {
  const resource = { _tag: "attachment", attachmentId: props.attachment.id } as const;
  const url = useAssetUrl(props.environmentId, resource);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={props.attachment.name}
      disabled={!url}
      onPress={() => {
        if (url) void tryOpenExternalUrl(url);
      }}
      className="gap-1"
    >
      {props.attachment.type === "image" && url ? (
        <Image
          source={assetImageSource(props.environmentId, resource, url)}
          cachePolicy="memory-disk"
          style={{ width: 160, height: 96, borderRadius: 8 }}
          contentFit="contain"
        />
      ) : null}
      <Text className="text-sm text-foreground underline">{props.attachment.name}</Text>
    </Pressable>
  );
}

export function AnsweredQuestionEntriesList(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | undefined;
  readonly entries: ReadonlyArray<AnsweredQuestionEntry>;
}) {
  return (
    <View className="gap-3">
      {props.entries.map((entry, index) => {
        const hasOptionChips = entry.selectedOptionLabels.length > 0;
        const customText = entry.customAnswerText?.trim() ?? "";
        const fallbackText =
          !hasOptionChips && !customText && !entry.noneSelected ? entry.answerText.trim() : "";
        const previousText = entry.previousAnswerText ?? entry.previousAssumptionText;
        return (
          <View
            key={entry.id}
            className={cn("gap-1.5", index > 0 && "border-t border-border-subtle pt-3")}
          >
            {entry.header && props.entries.length > 1 ? (
              <Text className="self-start rounded bg-subtle-strong px-1.5 py-0.5 text-2xs font-t3-semibold text-foreground-muted">
                {entry.header.toUpperCase()}
              </Text>
            ) : null}
            {entry.question ? (
              <QuestionText
                markdown={entry.question}
                environmentId={props.environmentId}
                threadId={props.threadId}
                workspaceRoot={null}
                muted
                preserveSoftBreaks
              />
            ) : null}
            {previousText ? (
              <Text className="text-xs text-foreground-muted line-through">{previousText}</Text>
            ) : null}
            {hasOptionChips ? (
              <View className="flex-row flex-wrap gap-1.5">
                {entry.selectedOptionLabels.map((label) => (
                  <View
                    key={label}
                    className="flex-row items-center gap-1.5 rounded-lg border border-primary/30 bg-primary/12 px-2.5 py-1"
                  >
                    <SymbolView name="checkmark" size={12} tintColorClassName="accent-primary" />
                    <Text className="text-sm font-t3-medium text-foreground">{label}</Text>
                  </View>
                ))}
              </View>
            ) : null}
            {customText || fallbackText ? (
              <View className="border-l-2 border-primary/50 pl-2.5">
                <QuestionText
                  markdown={customText || fallbackText}
                  environmentId={props.environmentId}
                  threadId={props.threadId}
                  workspaceRoot={null}
                  preserveSoftBreaks
                />
              </View>
            ) : null}
            {entry.noneSelected ? (
              <Text className="text-xs italic text-foreground-muted">{entry.answerText}</Text>
            ) : null}
            {entry.attachments.map((attachment) => (
              <AnswerAttachmentRow
                key={attachment.id}
                environmentId={props.environmentId}
                attachment={attachment}
              />
            ))}
          </View>
        );
      })}
    </View>
  );
}

export function MobileAnsweredQuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly presentation: AnsweredQuestionPresentation;
  readonly maxWidth: number | `${number}%`;
  readonly onOpenSheet: (target: MobileQuestionSheetTarget) => void;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const { presentation } = props;
  const dialogTarget: MobileQuestionSheetTarget | null =
    presentation.record !== null
      ? {
          kind: "record",
          environmentId: props.environmentId,
          question: presentation.record,
        }
      : presentation.editableQuestions.length > 0
        ? {
            kind: "native",
            environmentId: props.environmentId,
            threadId: props.threadId,
            questions: presentation.editableQuestions,
            currentAnswers: presentation.currentAnswers,
          }
        : null;
  const recordStatus = presentation.record?.status;
  const showLiveStatus =
    recordStatus !== undefined && recordStatus !== "answered" && recordStatus !== "accepted";
  const headerIcon =
    recordStatus === "assumed" || presentation.kind === "overturned"
      ? "arrow.triangle.branch"
      : recordStatus === "unanswered" ||
          recordStatus === "awaiting_user" ||
          recordStatus === "pending"
        ? "questionmark.circle.fill"
        : presentation.kind === "updated"
          ? "arrow.clockwise"
          : "checkmark.circle.fill";
  const headerTint =
    recordStatus === "assumed" || presentation.kind === "overturned"
      ? "accent-primary"
      : recordStatus === "unanswered" ||
          recordStatus === "awaiting_user" ||
          recordStatus === "pending"
        ? "accent-warning"
        : "accent-success";

  const content = (
    <View
      style={{ maxWidth: props.maxWidth }}
      className="w-full overflow-hidden rounded-2xl border border-border-subtle bg-card"
    >
      <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle bg-subtle px-3.5 py-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
          <SymbolView name={headerIcon} size={14} tintColorClassName={headerTint} />
          <Text numberOfLines={1} className="shrink text-xs font-t3-semibold text-foreground">
            {cardTitle(presentation, gt)}
          </Text>
          {showLiveStatus && recordStatus ? (
            <View className="rounded-full bg-warning/15 px-2 py-0.5">
              <Text className="text-2xs font-t3-medium text-warning">
                {statusLabel(recordStatus, gt)}
              </Text>
            </View>
          ) : null}
        </View>
        {dialogTarget !== null ? (
          <View className="flex-row items-center gap-1">
            <Text className="text-xs font-t3-medium text-primary">
              {canOperate ? gt`Re-answer` : gt`Details`}
            </Text>
            <SymbolView name="chevron.right" size={11} tintColorClassName="accent-primary" />
          </View>
        ) : null}
      </View>
      <View className="px-3.5 py-3">
        <AnsweredQuestionEntriesList
          environmentId={props.environmentId}
          threadId={props.threadId}
          entries={presentation.entries}
        />
      </View>
    </View>
  );

  if (dialogTarget === null) return content;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={canOperate ? gt`Reopen or change answer` : gt`View question details`}
      onPress={() => props.onOpenSheet(dialogTarget)}
      className="w-full items-end active:opacity-80"
    >
      {content}
    </Pressable>
  );
}

export function AnsweredQuestionSheet(props: {
  readonly target: MobileQuestionSheetTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { target } = props;
  const environmentId = target.environmentId;
  const liveRecord = useAtomValue(
    target.kind === "record"
      ? userQuestionRecordAtom(`${environmentId}\0${target.question.id}`)
      : NO_QUESTION_ATOM,
  );
  const record = target.kind === "record" ? (liveRecord ?? target.question) : null;
  const threadId = target.kind === "record" ? target.question.threadId : target.threadId;
  const questions = record ? record.questions : target.kind === "native" ? target.questions : [];
  const baselineAnswers = record
    ? (record.answer?.answers ?? record.assumption?.selections)
    : target.kind === "native"
      ? target.currentAnswers
      : undefined;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const answerUserQuestion = useAtomCommand(serverEnvironment.answerUserQuestion);
  const acceptAssumption = useAtomCommand(serverEnvironment.acceptUserQuestionAssumption);
  const dismissUserQuestion = useAtomCommand(serverEnvironment.dismissUserQuestion);
  const reopenUserQuestion = useAtomCommand(serverEnvironment.reopenUserQuestion);
  const dispatchCommand = useAtomCommand(orchestrationDispatchCommand);

  const autoAdvanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const otherInputRef = useRef<TextInputInstance>(null);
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
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the single-select auto-advance timer when the active question changes, inputs disable, or the sheet unmounts
  useEffect(() => {
    const clear = () => {
      if (autoAdvanceTimerRef.current !== null) {
        clearTimeout(autoAdvanceTimerRef.current);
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
        autoAdvanceTimerRef.current = setTimeout(() => {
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

  const handleSubmit = async () => {
    if (!submissionAnswers || submitting || !canOperate) return;
    setSubmitting(true);
    await (async () => {
      if (record !== null) {
        const result = await answerUserQuestion({
          environmentId,
          input: { questionId: record.id, answers: submissionAnswers },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            Alert.alert(
              gt`Could not submit answer`,
              error instanceof Error ? error.message : String(error),
            );
          }
          return;
        }
        props.onClose();
        return;
      }
      if (target.kind !== "native") return;
      const text = formatUserQuestionFollowUpMessage({
        questions: target.questions,
        answers: submissionAnswers,
        previousAnswers:
          Object.keys(target.currentAnswers).length > 0 ? target.currentAnswers : null,
      });
      const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const result = await dispatchCommand({
        environmentId,
        input: {
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:user-question-followup:${suffix}`),
          threadId: target.threadId,
          messageId: buildUserQuestionFollowUpMessageId(null, suffix),
          text,
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          dispatchMode: { type: "queue_after_active" },
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          Alert.alert(
            gt`Could not submit answer`,
            error instanceof Error ? error.message : String(error),
          );
        }
        return;
      }
      props.onClose();
    })().finally(() => {
      setSubmitting(false);
    });
  };

  const handleReopen = async () => {
    if (!record || submitting || !canOperate) return;
    setSubmitting(true);
    await reopenUserQuestion({
      environmentId,
      input: { questionId: record.id },
    })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          Alert.alert(
            gt`Could not reopen question`,
            error instanceof Error ? error.message : String(error),
          );
        }
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  const handleAcceptAssumption = async () => {
    if (!record || submitting || !canOperate) return;
    setSubmitting(true);
    await acceptAssumption({
      environmentId,
      input: { questionId: record.id },
    })
      .then((result) => {
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            Alert.alert(
              gt`Could not accept assumption`,
              error instanceof Error ? error.message : String(error),
            );
          }
          return;
        }
        props.onClose();
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  const handleDismiss = async () => {
    if (!record || submitting || !canOperate) return;
    setSubmitting(true);
    await dismissUserQuestion({
      environmentId,
      input: { questionId: record.id },
    })
      .then((result) => {
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            Alert.alert(
              gt`Could not dismiss question`,
              error instanceof Error ? error.message : String(error),
            );
          }
          return;
        }
        props.onClose();
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  return (
    <Sheet title={activeQuestion?.header ?? gt`Question`} onClose={props.onClose} fullHeight>
      <SheetScrollView contentContainerClassName="gap-4 px-4 pb-8 pt-3">
        <View className="flex-row items-center justify-between gap-2">
          <View className="rounded-full bg-subtle-strong px-2.5 py-0.5">
            <Text className="text-xs font-t3-medium text-foreground">
              {statusLabel(status, gt)}
            </Text>
          </View>
          {questions.length > 1 ? (
            <Text className="text-xs font-t3-medium tabular-nums text-foreground-muted">
              {progress.questionIndex + 1}/{questions.length}
            </Text>
          ) : null}
        </View>

        {questions.length > 1 ? (
          <View className="flex-row flex-wrap gap-1.5">
            {questions.map((question, index) => {
              const isActive = index === progress.questionIndex;
              const hasSelection = isQuestionSelectionComplete(
                question,
                selectedByQuestionId[question.id],
                customTextByQuestionId[question.id],
                previousAnswersSource?.[question.id],
              );
              return (
                <Pressable
                  key={question.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: isActive }}
                  onPress={() => handleSelectQuestionIndex(index)}
                  className={cn(
                    "flex-row items-center gap-1 rounded-lg px-2.5 py-1",
                    isActive ? "bg-primary/15 border border-primary/40" : "bg-subtle",
                  )}
                >
                  {hasSelection ? (
                    <SymbolView name="checkmark" size={11} tintColorClassName="accent-primary" />
                  ) : null}
                  <Text
                    className={cn(
                      "text-xs font-t3-medium",
                      isActive ? "text-foreground" : "text-foreground-muted",
                    )}
                  >
                    {question.header}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {record?.status === "awaiting_user" ? (
          <View className="gap-1 rounded-xl border border-warning/35 bg-warning/10 p-3">
            <Text className="text-xs font-t3-semibold text-foreground">
              <T>Agent is waiting for your answer</T>
            </Text>
            {record.waitingReason ? (
              <QuestionText
                markdown={record.waitingReason}
                environmentId={environmentId}
                threadId={threadId}
                workspaceRoot={null}
                onOpenLink={props.onClose}
                preserveSoftBreaks
              />
            ) : null}
          </View>
        ) : null}

        {record?.assumption ? (
          <View className="gap-1 rounded-xl border border-primary/30 bg-primary/8 p-3">
            <Text className="text-xs font-t3-semibold text-foreground">
              <T>Agent proceeded with assumption</T>
            </Text>
            {activeQuestion ? (
              <Text className="text-xs font-t3-medium text-foreground">
                {formatUserQuestionSelectionSummary(
                  record.assumption.selections[activeQuestion.id],
                ) || gt`Custom assumption`}
              </Text>
            ) : null}
            <QuestionText
              markdown={record.assumption.reasoning}
              environmentId={environmentId}
              threadId={threadId}
              workspaceRoot={null}
              onOpenLink={props.onClose}
              preserveSoftBreaks
            />
          </View>
        ) : null}

        {activeQuestion ? (
          <View className="gap-3">
            <QuestionText
              markdown={activeQuestion.question}
              environmentId={environmentId}
              threadId={threadId}
              workspaceRoot={null}
              onOpenLink={props.onClose}
              preserveSoftBreaks
            />
            {activeQuestion.body ? (
              <QuestionText
                markdown={activeQuestion.body}
                environmentId={environmentId}
                threadId={threadId}
                workspaceRoot={null}
                onOpenLink={props.onClose}
                preserveSoftBreaks
              />
            ) : null}

            <View className="gap-2">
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
                  <Pressable
                    key={optionValue}
                    accessibilityRole={activeQuestion.multiSelect ? "checkbox" : "radio"}
                    accessibilityState={{
                      checked: isSelected,
                      disabled: !isEditable || !canOperate || submitting,
                    }}
                    disabled={!isEditable || !canOperate || submitting}
                    onPress={() => handleToggleOption(activeQuestion, optionValue)}
                    className={cn(
                      "flex-row items-start gap-3 rounded-xl border px-3 py-2.5",
                      isSelected
                        ? "border-primary/45 bg-primary/10"
                        : "border-border-subtle bg-card",
                    )}
                  >
                    <View className="pt-0.5">
                      {activeQuestion.multiSelect ? (
                        <View
                          className={cn(
                            "size-5 items-center justify-center rounded-md border",
                            isSelected
                              ? "border-primary bg-primary"
                              : "border-foreground/55 bg-transparent",
                          )}
                        >
                          {isSelected ? (
                            <SymbolView
                              name="checkmark"
                              size={12}
                              tintColorClassName="accent-primary-foreground"
                            />
                          ) : null}
                        </View>
                      ) : (
                        <RadioIndicator selected={isSelected} />
                      )}
                    </View>
                    <View className="min-w-0 flex-1 gap-0.5">
                      <View className="flex-row flex-wrap items-center gap-1.5">
                        <Text className="text-sm font-t3-medium text-foreground">
                          {option.label}
                        </Text>
                        {option.recommended ? (
                          <View className="rounded bg-primary/15 px-1.5 py-0.5">
                            <Text className="text-2xs font-t3-medium text-primary">
                              <T>Recommended</T>
                            </Text>
                          </View>
                        ) : null}
                        {wasAssumed ? (
                          <View className="rounded bg-primary/15 px-1.5 py-0.5">
                            <Text className="text-2xs font-t3-medium text-primary">
                              <T>Proceeded with</T>
                            </Text>
                          </View>
                        ) : null}
                        {wasAnswered ? (
                          <View className="rounded bg-success/15 px-1.5 py-0.5">
                            <Text className="text-2xs font-t3-medium text-success">
                              <T>Your answer</T>
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      {option.description && option.description !== option.label ? (
                        <Text className="text-xs leading-4 text-foreground-muted">
                          {option.description}
                        </Text>
                      ) : null}
                      {option.preview ? (
                        <View className="mt-1.5 rounded-lg border border-border-subtle bg-subtle px-2.5 py-2">
                          <QuestionText
                            markdown={option.preview}
                            environmentId={environmentId}
                            threadId={threadId}
                            workspaceRoot={null}
                            onOpenLink={props.onClose}
                            preserveSoftBreaks
                          />
                        </View>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
              {activeQuestion.allowCustomAnswer !== false && isEditable && canOperate ? (
                (() => {
                  const hasCustomText = activeCustomText.trim().length > 0;
                  const otherSelected =
                    hasCustomText || (!activeQuestion.multiSelect && activeOtherFocused);
                  const hasOptions = activeQuestion.options.length > 0;
                  const otherPlaceholder = !hasOptions
                    ? gt`Type your answer`
                    : activeQuestion.multiSelect
                      ? gt`Other: add your own answer…`
                      : gt`Other: type your own answer…`;
                  return (
                    <Pressable
                      disabled={submitting}
                      onPress={() => otherInputRef.current?.focus()}
                      className={cn(
                        "flex-row items-start gap-3 rounded-xl border px-3 py-2.5",
                        otherSelected
                          ? "border-primary/45 bg-primary/10"
                          : "border-border-subtle bg-card",
                      )}
                    >
                      {hasOptions ? (
                        <View className="pt-0.5">
                          {activeQuestion.multiSelect ? (
                            <View
                              className={cn(
                                "size-5 items-center justify-center rounded-md border",
                                otherSelected
                                  ? "border-primary bg-primary"
                                  : "border-foreground/55 bg-transparent",
                              )}
                            >
                              {otherSelected ? (
                                <SymbolView
                                  name="checkmark"
                                  size={12}
                                  tintColorClassName="accent-primary-foreground"
                                />
                              ) : null}
                            </View>
                          ) : (
                            <RadioIndicator selected={otherSelected} />
                          )}
                        </View>
                      ) : null}
                      <TextInput
                        ref={otherInputRef}
                        multiline
                        editable={!submitting}
                        value={activeCustomText}
                        onFocus={() => {
                          clearAutoAdvance();
                          setOtherFocusedQuestionId(activeQuestion.id);
                        }}
                        onBlur={() =>
                          setOtherFocusedQuestionId((current) =>
                            current === activeQuestion.id ? null : current,
                          )
                        }
                        onChangeText={(nextValue) =>
                          handleChangeCustomText(activeQuestion, nextValue)
                        }
                        placeholder={otherPlaceholder}
                        placeholderTextColorClassName="accent-foreground-muted"
                        className="min-h-6 flex-1 p-0 text-sm text-foreground"
                        textAlignVertical="top"
                      />
                    </Pressable>
                  );
                })()
              ) : activeQuestion.allowCustomAnswer !== false &&
                activeCustomText.trim().length > 0 ? (
                <View className="flex-row items-start gap-3 rounded-xl border border-primary/45 bg-primary/10 px-3 py-2.5">
                  {activeQuestion.options.length > 0 ? (
                    <View className="pt-0.5">
                      {activeQuestion.multiSelect ? (
                        <View className="size-5 items-center justify-center rounded-md border border-primary bg-primary">
                          <SymbolView
                            name="checkmark"
                            size={12}
                            tintColorClassName="accent-primary-foreground"
                          />
                        </View>
                      ) : (
                        <RadioIndicator selected />
                      )}
                    </View>
                  ) : null}
                  <Text className="min-w-0 flex-1 text-sm text-foreground">{activeCustomText}</Text>
                </View>
              ) : null}
            </View>
          </View>
        ) : null}

        <View className="gap-2 pt-2">
          {(() => {
            const canGoPrevious = questions.length > 1 && progress.questionIndex > 0;
            const primaryStepsNext =
              questions.length > 1 &&
              !isLastQuestion &&
              (isOpenUnanswered || submissionAnswers === null);
            const submitDisabled =
              submitting ||
              !canOperate ||
              submissionAnswers === null ||
              (status === "answered" && !answersChanged);
            const submitLabel =
              record?.status === "assumed" || status === "accepted"
                ? gt`Override & send to thread`
                : !isOpenOrAssumed
                  ? gt`Send updated answer`
                  : questions.length > 1
                    ? gt`Submit answers`
                    : gt`Submit answer`;

            if (isOpenOrAssumed && record !== null) {
              return (
                <>
                  <View className="flex-row items-center gap-2">
                    {canGoPrevious ? (
                      <Button
                        tone="secondary"
                        label={gt`Previous`}
                        disabled={submitting}
                        onPress={handlePreviousQuestion}
                      />
                    ) : null}
                    <View className="min-w-0 flex-1">
                      {primaryStepsNext ? (
                        <Button
                          tone="primary"
                          fullWidth
                          label={gt`Next question`}
                          disabled={submitting || !canOperate || !canAdvance}
                          onPress={handleAdvanceQuestion}
                        />
                      ) : (
                        <Button
                          tone="primary"
                          fullWidth
                          label={submitLabel}
                          disabled={submitDisabled}
                          loading={submitting}
                          onPress={() => void handleSubmit()}
                        />
                      )}
                    </View>
                  </View>
                  {!primaryStepsNext && questions.length > 1 && !isLastQuestion ? (
                    <Button
                      tone="secondary"
                      fullWidth
                      label={gt`Next question`}
                      disabled={submitting || !canAdvance}
                      onPress={handleAdvanceQuestion}
                    />
                  ) : null}
                  {record.status === "assumed" ? (
                    <Button
                      tone="secondary"
                      fullWidth
                      label={gt`Accept assumption`}
                      disabled={submitting || !canOperate}
                      onPress={() => void handleAcceptAssumption()}
                    />
                  ) : null}
                  <Button
                    tone="text"
                    fullWidth
                    label={gt`Dismiss`}
                    disabled={submitting || !canOperate}
                    onPress={() => void handleDismiss()}
                  />
                </>
              );
            }

            return (
              <>
                {isEditable ? (
                  <View className="flex-row items-center gap-2">
                    {canGoPrevious ? (
                      <Button
                        tone="secondary"
                        label={gt`Previous`}
                        disabled={submitting}
                        onPress={handlePreviousQuestion}
                      />
                    ) : null}
                    {primaryStepsNext ? (
                      <View className="min-w-0 flex-1">
                        <Button
                          tone="primary"
                          fullWidth
                          label={gt`Next question`}
                          disabled={submitting || !canOperate || !canAdvance}
                          onPress={handleAdvanceQuestion}
                        />
                      </View>
                    ) : submissionAnswers !== null ? (
                      <View className="min-w-0 flex-1">
                        <Button
                          tone="primary"
                          fullWidth
                          label={submitLabel}
                          disabled={submitDisabled}
                          loading={submitting}
                          onPress={() => void handleSubmit()}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}
                {isEditable && !primaryStepsNext && questions.length > 1 && !isLastQuestion ? (
                  <Button
                    tone="secondary"
                    fullWidth
                    label={gt`Next question`}
                    disabled={submitting || !canAdvance}
                    onPress={handleAdvanceQuestion}
                  />
                ) : null}
                {record !== null ? (
                  <Button
                    tone="secondary"
                    fullWidth
                    icon="arrow.clockwise"
                    label={gt`Reopen`}
                    disabled={submitting || !canOperate}
                    onPress={() => void handleReopen()}
                  />
                ) : null}
              </>
            );
          })()}
        </View>
      </SheetScrollView>
    </Sheet>
  );
}
