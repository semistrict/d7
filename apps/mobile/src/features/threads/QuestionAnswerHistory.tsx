import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { UserInputAttachmentAnswerPayload } from "@t3tools/contracts/providerPolicy";
import { normalizeRawQuestionAnswers } from "@t3tools/client-runtime/user-question";
import type { getQuestionAnswerHistory } from "@t3tools/client-runtime/work-log/user-input";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useGT } from "gt-react-native";
import { useContext } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { useEnvironmentScope } from "../../state/session";
import {
  AnsweredQuestionEntriesList,
  MobileAnsweredQuestionContext,
  type MobileQuestionSheetTarget,
} from "./AnsweredQuestionSheet";

export function QuestionAnswerHistory(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly requestId?: RuntimeRequestId;
  readonly answer?: UserInputAttachmentAnswerPayload;
  readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly entries: ReturnType<typeof getQuestionAnswerHistory>["entries"];
}) {
  const gt = useGT();
  const questionContext = useContext(MobileAnsweredQuestionContext);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);

  const mappedEntries = props.entries.map((entry) => ({
    id: entry.id,
    header: entry.header,
    question: entry.question ?? "",
    answerText: entry.text,
    selectedOptionLabels: entry.selectedOptionLabels,
    customAnswerText: entry.customAnswerText,
    noneSelected: entry.noneSelected,
    attachments: entry.attachments,
  }));

  const dialogTarget: MobileQuestionSheetTarget | null = (() => {
    if (!questionContext) return null;
    const requestId = props.requestId ?? props.answer?.requestId;
    if (requestId) {
      const matchedRecord = questionContext.threadUserQuestions.find(
        (candidate) => candidate.requestId === requestId,
      );
      if (matchedRecord) {
        return {
          kind: "record",
          environmentId: props.environmentId,
          question: matchedRecord,
        };
      }
    }
    if (props.questions && props.questions.length > 0 && props.threadId) {
      return {
        kind: "native",
        environmentId: props.environmentId,
        threadId: props.threadId,
        questions: props.questions,
        currentAnswers: normalizeRawQuestionAnswers(props.questions, props.answer?.answers),
      };
    }
    return null;
  })();

  return (
    <View className="ms-7 mt-1.5 gap-3 rounded-xl border border-border-subtle bg-card p-3">
      <AnsweredQuestionEntriesList
        environmentId={props.environmentId}
        threadId={props.threadId}
        entries={mappedEntries}
      />
      {dialogTarget !== null && questionContext !== null ? (
        <View className="border-t border-border-subtle pt-2.5">
          <Button
            tone="secondary"
            size="compact"
            icon="pencil"
            label={canOperate ? gt`Reopen or change answer` : gt`View question`}
            onPress={() => questionContext.openQuestionSheet(dialogTarget)}
          />
        </View>
      ) : null}
    </View>
  );
}
