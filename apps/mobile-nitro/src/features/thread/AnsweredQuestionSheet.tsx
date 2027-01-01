import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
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
import { T3UIKit } from "app-t3uikit";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import { useState } from "react";
import { renderRoot, Text, TextInput, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { orchestrationDispatchCommand } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";

export type NitroQuestionSheetTarget =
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

type ActiveSheetTarget = NitroQuestionSheetTarget & { readonly session: number };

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

export function useNitroThreadUserQuestions(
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

const sheetTargetAtom = Atom.make<ActiveSheetTarget | null>(null).pipe(Atom.keepAlive);
let sheetController: ViewController | undefined;
let nativeKit: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (nativeKit ??= new T3UIKit());

export function openAnsweredQuestionSheet(target: NitroQuestionSheetTarget) {
  const session = ++sessions;
  const active: ActiveSheetTarget = { ...target, session };
  appAtomRegistry.set(sheetTargetAtom, active);
  if (sheetController === undefined) {
    sheetController = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <AnsweredQuestionSheetHost />
      </RegistryContext.Provider>,
      sheetController,
    );
  }
  const title =
    target.kind === "record"
      ? (target.question.questions[0]?.header ?? mNow(msg("Question")))
      : (target.questions[0]?.header ?? mNow(msg("Question")));
  uikit().presentSheet(
    sheetController,
    title,
    "",
    true,
    () => {},
    () => {
      if (appAtomRegistry.get(sheetTargetAtom)?.session === session) {
        appAtomRegistry.set(sheetTargetAtom, null);
      }
    },
  );
}

function dismissSheet(session: number) {
  if (appAtomRegistry.get(sheetTargetAtom)?.session !== session) return;
  appAtomRegistry.set(sheetTargetAtom, null);
  uikit().dismissSheet();
}

function statusLabel(
  status: UserQuestionRecord["status"],
  m: ReturnType<typeof useMessages>,
): string {
  switch (status) {
    case "pending":
      return m(msg("Waiting"));
    case "awaiting_user":
      return m(msg("Needs answer"));
    case "unanswered":
      return m(msg("Unanswered"));
    case "assumed":
      return m(msg("Assumed"));
    case "accepted":
      return m(msg("Accepted"));
    case "answered":
      return m(msg("Answered"));
    case "dismissed":
      return m(msg("Dismissed"));
  }
}

function cardTitle(
  presentation: AnsweredQuestionPresentation,
  m: ReturnType<typeof useMessages>,
): string {
  const count = presentation.entries.length;
  if (presentation.kind === "overturned") {
    return m(msg("Updated assumption"));
  }
  if (presentation.kind === "updated") {
    return m(
      msg`${plural(
        { count },
        {
          one: "Updated answer",
          other: part`Updated ${{ count }} answers`,
        },
      )}`,
    );
  }
  return m(
    msg`${plural(
      { count },
      {
        one: "Answered question",
        other: part`Answered ${{ count }} questions`,
      },
    )}`,
  );
}

export function NitroAnsweredQuestionEntries(props: {
  readonly threadRef: ScopedThreadRef;
  readonly entries: ReadonlyArray<AnsweredQuestionEntry>;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 10 }}>
      {props.entries.map((entry, index) => {
        const hasOptionChips = entry.selectedOptionLabels.length > 0;
        const customText = entry.customAnswerText?.trim() ?? "";
        const fallbackText =
          !hasOptionChips && !customText && !entry.noneSelected ? entry.answerText.trim() : "";
        const previousText = entry.previousAnswerText ?? entry.previousAssumptionText;
        return (
          <View key={entry.id} layout={{ gap: 6 }}>
            {index > 0 ? (
              <View
                layout={{ height: 1, marginBottom: 4 }}
                style={{ background: theme.borderSubtle }}
              />
            ) : null}
            {entry.header && props.entries.length > 1 ? (
              <View
                layout={{
                  alignSelf: "flex-start",
                  paddingLeft: 6,
                  paddingRight: 6,
                  paddingTop: 2,
                  paddingBottom: 2,
                }}
                style={{ background: theme.subtleStrong, cornerRadius: 4 }}
              >
                <Text fontSize={10} fontWeight="bold" color={theme.muted}>
                  {entry.header.toUpperCase()}
                </Text>
              </View>
            ) : null}
            {entry.question ? (
              <MessageMarkdown threadRef={props.threadRef} text={entry.question} />
            ) : null}
            {previousText ? (
              <Text fontSize={12} color={theme.secondary}>
                {previousText}
              </Text>
            ) : null}
            {hasOptionChips ? (
              <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {entry.selectedOptionLabels.map((label) => (
                  <View
                    key={label}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingLeft: 10,
                      paddingRight: 10,
                      paddingTop: 5,
                      paddingBottom: 5,
                      borderWidth: 1,
                    }}
                    style={{
                      background: colorWithAlpha(theme.primaryText, 0.12),
                      borderColor: colorWithAlpha(theme.primaryText, 0.3),
                      cornerRadius: 10,
                    }}
                  >
                    <Icon name="checkmark" size={11} color={theme.primaryText} />
                    <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                      {label}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
            {customText || fallbackText ? (
              <View layout={{ flexDirection: "row", alignItems: "stretch", gap: 8 }}>
                <View
                  layout={{ width: 2 }}
                  style={{
                    background: colorWithAlpha(theme.primaryText, 0.45),
                    cornerRadius: 1,
                  }}
                />
                <View layout={{ flex: 1, minWidth: 0 }}>
                  <MessageMarkdown threadRef={props.threadRef} text={customText || fallbackText} />
                </View>
              </View>
            ) : null}
            {entry.noneSelected ? (
              <Text fontSize={13} color={theme.muted}>
                {entry.answerText}
              </Text>
            ) : null}
            {entry.attachments.map((attachment) => (
              <Text key={attachment.id} fontSize={13} color={theme.foreground}>
                {attachment.name}
              </Text>
            ))}
          </View>
        );
      })}
    </View>
  );
}

export function NitroAnsweredQuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly presentation: AnsweredQuestionPresentation;
}) {
  const theme = useTheme();
  const m = useMessages();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const { presentation } = props;
  const dialogTarget: NitroQuestionSheetTarget | null =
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
  const headerColor =
    recordStatus === "assumed" || presentation.kind === "overturned"
      ? theme.primaryText
      : recordStatus === "unanswered" ||
          recordStatus === "awaiting_user" ||
          recordStatus === "pending"
        ? theme.warning
        : theme.done;

  const card = (
    <View
      layout={{ alignSelf: "stretch", borderWidth: 1 }}
      style={{ background: theme.cardAlt, borderColor: theme.border, cornerRadius: 18 }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 9,
          paddingBottom: 9,
        }}
        style={{ background: theme.subtle }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          <Icon name={headerIcon} size={13} color={headerColor} />
          <Text
            fontSize={12}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1, minWidth: 0 }}
          >
            {cardTitle(presentation, m)}
          </Text>
          {showLiveStatus && recordStatus ? (
            <View
              layout={{ paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2 }}
              style={{ background: colorWithAlpha(theme.warning, 0.16), cornerRadius: 999 }}
            >
              <Text fontSize={10} fontWeight="medium" color={theme.warning}>
                {statusLabel(recordStatus, m)}
              </Text>
            </View>
          ) : null}
        </View>
        {dialogTarget !== null ? (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
            <Text fontSize={12} fontWeight="medium" color={theme.primaryText}>
              {canOperate ? m(msg("Re-answer")) : m(msg("Details"))}
            </Text>
            <Icon name="chevron.right" size={10} color={theme.primaryText} />
          </View>
        ) : null}
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      <View layout={{ padding: 14 }}>
        <NitroAnsweredQuestionEntries
          threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
          entries={presentation.entries}
        />
      </View>
    </View>
  );

  if (dialogTarget === null) return card;
  return (
    <Pressable
      onPress={() => openAnsweredQuestionSheet(dialogTarget)}
      accessibilityTitle={
        canOperate ? m(msg("Reopen or change answer")) : m(msg("View question details"))
      }
      layout={{ alignSelf: "stretch" }}
    >
      {card}
    </Pressable>
  );
}

function AnsweredQuestionSheetHost() {
  const target = useAtomValue(sheetTargetAtom);
  if (target === null) return null;
  return <AnsweredQuestionSheetBody key={target.session} target={target} />;
}

function AnsweredQuestionSheetBody(props: { readonly target: ActiveSheetTarget }) {
  const theme = useTheme();
  const m = useMessages();
  const { target } = props;
  const environmentId = target.environmentId;
  const liveRecord = useAtomValue(
    target.kind === "record"
      ? userQuestionRecordAtom(`${environmentId}\0${target.question.id}`)
      : NO_QUESTION_ATOM,
  );
  const record = target.kind === "record" ? (liveRecord ?? target.question) : null;
  const threadId = record ? record.threadId : target.kind === "native" ? target.threadId : null;
  const threadRef = threadId ? { environmentId, threadId } : null;
  const closeSheet = () => dismissSheet(target.session);
  const questions = record ? record.questions : target.kind === "native" ? target.questions : [];
  const baselineAnswers = record
    ? (record.answer?.answers ?? record.assumption?.selections)
    : target.kind === "native"
      ? target.currentAnswers
      : undefined;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const [activeIndex, setActiveIndex] = useState(0);
  const [selectedByQuestionId, setSelectedByQuestionId] = useState<
    Record<string, ReadonlyArray<string>>
  >(() => initialQuestionSelections(questions, baselineAnswers));
  const [customTextByQuestionId, setCustomTextByQuestionId] = useState<Record<string, string>>(() =>
    initialQuestionCustomText(questions, baselineAnswers),
  );
  const [customTextRevision, setCustomTextRevision] = useState(0);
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

  const activeSelected = activeQuestion ? (selectedByQuestionId[activeQuestion.id] ?? []) : [];
  const activeCustomText = activeQuestion ? (customTextByQuestionId[activeQuestion.id] ?? "") : "";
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
      setCustomTextRevision((rev) => rev + 1);
    }
  };

  const handleSubmit = async () => {
    if (!submissionAnswers || submitting || !canOperate) return;
    setSubmitting(true);
    await (async () => {
      if (record !== null) {
        const result = await runAtomCommand(appAtomRegistry, serverEnvironment.answerUserQuestion, {
          environmentId,
          input: { questionId: record.id, answers: submissionAnswers },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            alert(
              m(msg("Could not submit answer")),
              error instanceof Error ? error.message : String(error),
            );
          }
          return;
        }
        dismissSheet(target.session);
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
      const result = await runAtomCommand(appAtomRegistry, orchestrationDispatchCommand, {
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
          alert(
            m(msg("Could not submit answer")),
            error instanceof Error ? error.message : String(error),
          );
        }
        return;
      }
      dismissSheet(target.session);
    })().finally(() => {
      setSubmitting(false);
    });
  };

  const handleReopen = async () => {
    if (!record || submitting || !canOperate) return;
    setSubmitting(true);
    await runAtomCommand(appAtomRegistry, serverEnvironment.reopenUserQuestion, {
      environmentId,
      input: { questionId: record.id },
    })
      .then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          alert(
            m(msg("Could not reopen question")),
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
    await runAtomCommand(appAtomRegistry, serverEnvironment.acceptUserQuestionAssumption, {
      environmentId,
      input: { questionId: record.id },
    })
      .then((result) => {
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            alert(
              m(msg("Could not accept assumption")),
              error instanceof Error ? error.message : String(error),
            );
          }
          return;
        }
        dismissSheet(target.session);
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  const handleDismiss = async () => {
    if (!record || submitting || !canOperate) return;
    setSubmitting(true);
    await runAtomCommand(appAtomRegistry, serverEnvironment.dismissUserQuestion, {
      environmentId,
      input: { questionId: record.id },
    })
      .then((result) => {
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            alert(
              m(msg("Could not dismiss question")),
              error instanceof Error ? error.message : String(error),
            );
          }
          return;
        }
        dismissSheet(target.session);
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  return (
    <ScrollPage>
      <View layout={{ padding: 16, gap: 16 }}>
        <View
          layout={{
            alignSelf: "flex-start",
            paddingLeft: 10,
            paddingRight: 10,
            paddingTop: 4,
            paddingBottom: 4,
          }}
          style={{ background: theme.subtleStrong, cornerRadius: 999 }}
        >
          <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
            {statusLabel(status, m)}
          </Text>
        </View>

        {questions.length > 1 ? (
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {questions.map((question, index) => {
              const isActive = index === boundedIndex;
              const hasSelection = isQuestionSelectionComplete(
                question,
                selectedByQuestionId[question.id],
                customTextByQuestionId[question.id],
                previousAnswersSource?.[question.id],
              );
              return (
                <Pressable
                  key={question.id}
                  onPress={() => setActiveIndex(index)}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingLeft: 10,
                    paddingRight: 10,
                    paddingTop: 6,
                    paddingBottom: 6,
                    borderWidth: 1,
                  }}
                  style={{
                    background: isActive ? colorWithAlpha(theme.primaryText, 0.14) : theme.subtle,
                    borderColor: isActive
                      ? colorWithAlpha(theme.primaryText, 0.4)
                      : theme.borderSubtle,
                    cornerRadius: 10,
                  }}
                >
                  {hasSelection ? (
                    <Icon name="checkmark" size={11} color={theme.primaryText} />
                  ) : null}
                  <Text
                    fontSize={12}
                    fontWeight="medium"
                    color={isActive ? theme.foreground : theme.muted}
                  >
                    {question.header}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {record?.status === "awaiting_user" ? (
          <View
            layout={{ gap: 4, padding: 12, borderWidth: 1 }}
            style={{
              background: colorWithAlpha(theme.warning, 0.1),
              borderColor: colorWithAlpha(theme.warning, 0.35),
              cornerRadius: 14,
            }}
          >
            <Text fontSize={12} fontWeight="bold" color={theme.foreground}>
              {m(msg("Agent is waiting for your answer"))}
            </Text>
            {record.waitingReason ? (
              threadRef ? (
                <MessageMarkdown
                  threadRef={threadRef}
                  onOpenLink={closeSheet}
                  text={record.waitingReason}
                />
              ) : (
                <Text fontSize={12} color={theme.muted}>
                  {record.waitingReason}
                </Text>
              )
            ) : null}
          </View>
        ) : null}

        {record?.assumption ? (
          <View
            layout={{ gap: 4, padding: 12, borderWidth: 1 }}
            style={{
              background: colorWithAlpha(theme.primaryText, 0.08),
              borderColor: colorWithAlpha(theme.primaryText, 0.3),
              cornerRadius: 14,
            }}
          >
            <Text fontSize={12} fontWeight="bold" color={theme.foreground}>
              {m(msg("Agent proceeded with assumption"))}
            </Text>
            {activeQuestion ? (
              <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
                {formatUserQuestionSelectionSummary(
                  record.assumption.selections[activeQuestion.id],
                ) || m(msg("Custom assumption"))}
              </Text>
            ) : null}
            {threadRef ? (
              <MessageMarkdown
                threadRef={threadRef}
                onOpenLink={closeSheet}
                text={record.assumption.reasoning}
              />
            ) : (
              <Text fontSize={12} color={theme.muted}>
                {record.assumption.reasoning}
              </Text>
            )}
          </View>
        ) : null}

        {activeQuestion ? (
          <View layout={{ gap: 12 }}>
            {threadRef ? (
              <MessageMarkdown
                threadRef={threadRef}
                onOpenLink={closeSheet}
                text={activeQuestion.question}
              />
            ) : (
              <Text fontSize={16} lineHeight={22} fontWeight="bold" color={theme.foreground}>
                {activeQuestion.question}
              </Text>
            )}
            {activeQuestion.body ? (
              threadRef ? (
                <MessageMarkdown
                  threadRef={threadRef}
                  onOpenLink={closeSheet}
                  text={activeQuestion.body}
                />
              ) : (
                <Text fontSize={14} lineHeight={20} color={theme.muted}>
                  {activeQuestion.body}
                </Text>
              )
            ) : null}

            <View layout={{ gap: 8 }}>
              {activeQuestion.options.map((option) => {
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
                  <Pressable
                    key={optionValue}
                    onPress={() => handleToggleOption(activeQuestion, optionValue)}
                    layout={{
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 10,
                      padding: 12,
                      borderWidth: 1,
                    }}
                    style={{
                      background: isSelected
                        ? colorWithAlpha(theme.primaryText, 0.12)
                        : theme.cardAlt,
                      borderColor: isSelected
                        ? colorWithAlpha(theme.primaryText, 0.45)
                        : theme.border,
                      cornerRadius: 14,
                    }}
                  >
                    <View layout={{ paddingTop: 2 }}>
                      <Icon
                        name={
                          activeQuestion.multiSelect
                            ? isSelected
                              ? "checkmark.square.fill"
                              : "square"
                            : isSelected
                              ? "checkmark.circle.fill"
                              : "circle"
                        }
                        size={16}
                        color={isSelected ? theme.primaryText : theme.iconSubtle}
                      />
                    </View>
                    <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View
                        layout={{
                          flexDirection: "row",
                          flexWrap: "wrap",
                          alignItems: "center",
                          gap: 6,
                        }}
                      >
                        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                          {option.label}
                        </Text>
                        {option.recommended ? (
                          <View
                            layout={{
                              paddingLeft: 6,
                              paddingRight: 6,
                              paddingTop: 2,
                              paddingBottom: 2,
                            }}
                            style={{
                              background: colorWithAlpha(theme.primaryText, 0.14),
                              cornerRadius: 6,
                            }}
                          >
                            <Text fontSize={10} fontWeight="medium" color={theme.primaryText}>
                              {m(msg("Recommended"))}
                            </Text>
                          </View>
                        ) : null}
                        {wasAssumed ? (
                          <View
                            layout={{
                              paddingLeft: 6,
                              paddingRight: 6,
                              paddingTop: 2,
                              paddingBottom: 2,
                            }}
                            style={{
                              background: colorWithAlpha(theme.primaryText, 0.14),
                              cornerRadius: 6,
                            }}
                          >
                            <Text fontSize={10} fontWeight="medium" color={theme.primaryText}>
                              {m(msg("Proceeded with"))}
                            </Text>
                          </View>
                        ) : null}
                        {wasAnswered ? (
                          <View
                            layout={{
                              paddingLeft: 6,
                              paddingRight: 6,
                              paddingTop: 2,
                              paddingBottom: 2,
                            }}
                            style={{
                              background: colorWithAlpha(theme.done, 0.16),
                              cornerRadius: 6,
                            }}
                          >
                            <Text fontSize={10} fontWeight="medium" color={theme.done}>
                              {m(msg("Your answer"))}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      {option.description && option.description !== option.label ? (
                        <Text fontSize={12} lineHeight={17} color={theme.muted}>
                          {option.description}
                        </Text>
                      ) : null}
                      {option.preview ? (
                        <View
                          layout={{ marginTop: 6, padding: 8, borderWidth: 1 }}
                          style={{
                            background: theme.subtle,
                            borderColor: theme.borderSubtle,
                            cornerRadius: 10,
                          }}
                        >
                          {threadRef ? (
                            <MessageMarkdown
                              threadRef={threadRef}
                              onOpenLink={closeSheet}
                              text={option.preview}
                            />
                          ) : (
                            <Text fontSize={12} lineHeight={17} color={theme.muted}>
                              {option.preview}
                            </Text>
                          )}
                        </View>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
            </View>

            {activeQuestion.allowCustomAnswer !== false && isEditable && canOperate ? (
              <View layout={{ gap: 6 }}>
                <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                  {m(msg("Other (custom answer)"))}
                </Text>
                <TextInput
                  key={`${activeQuestion.id}:${customTextRevision}`}
                  placeholder={
                    activeQuestion.multiSelect
                      ? m(msg("Add a custom answer or extra guidance…"))
                      : m(msg("Type a custom answer or extra guidance…"))
                  }
                  defaultValue={activeCustomText}
                  onTextChanged={(change) =>
                    setCustomTextByQuestionId((existing) => ({
                      ...existing,
                      [activeQuestion.id]: change.text,
                    }))
                  }
                  onBeforeTextChange={(edit) => (!submitting ? edit.proposedText : edit.text)}
                  layout={{
                    minHeight: 52,
                    paddingLeft: 14,
                    paddingRight: 14,
                    paddingTop: 10,
                    paddingBottom: 10,
                    borderWidth: 1,
                  }}
                  style={{
                    background: theme.inputBackground,
                    cornerRadius: 14,
                    borderColor: theme.inputBorder,
                  }}
                />
              </View>
            ) : activeQuestion.allowCustomAnswer !== false && activeCustomText.trim().length > 0 ? (
              <View layout={{ gap: 6 }}>
                <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                  {m(msg("Other (custom answer)"))}
                </Text>
                <View
                  layout={{ padding: 12, borderWidth: 1 }}
                  style={{
                    background: theme.cardAlt,
                    cornerRadius: 14,
                    borderColor: theme.border,
                  }}
                >
                  <Text fontSize={14} lineHeight={20} color={theme.foreground}>
                    {activeCustomText}
                  </Text>
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

        <View layout={{ gap: 8, paddingTop: 4 }}>
          {isOpenOrAssumed && record !== null ? (
            <>
              <Button
                tone="primary"
                label={
                  record.status === "assumed"
                    ? m(msg("Override & send to thread"))
                    : m(msg("Submit answer"))
                }
                disabled={submitting || !canOperate || submissionAnswers === null}
                onPress={() => void handleSubmit()}
              />
              {record.status === "assumed" ? (
                <Button
                  tone="secondary"
                  label={m(msg("Accept assumption"))}
                  disabled={submitting || !canOperate}
                  onPress={() => void handleAcceptAssumption()}
                />
              ) : null}
              <Button
                tone="text"
                label={m(msg("Dismiss"))}
                disabled={submitting || !canOperate}
                onPress={() => void handleDismiss()}
              />
            </>
          ) : (
            <>
              {isEditable && submissionAnswers !== null ? (
                <Button
                  tone="primary"
                  label={
                    status === "accepted"
                      ? m(msg("Override & send to thread"))
                      : m(msg("Send updated answer"))
                  }
                  disabled={submitting || !canOperate || (status === "answered" && !answersChanged)}
                  onPress={() => void handleSubmit()}
                />
              ) : null}
              {record !== null ? (
                <Button
                  tone="secondary"
                  label={m(msg("Reopen"))}
                  disabled={submitting || !canOperate}
                  onPress={() => void handleReopen()}
                />
              ) : null}
            </>
          )}
        </View>
      </View>
    </ScrollPage>
  );
}

export type NitroUserInputItemsByRequestId = ReadonlyMap<
  RuntimeRequestId,
  Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>
>;
