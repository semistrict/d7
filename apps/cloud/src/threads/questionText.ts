import type { Delivery } from "@t3tools/contracts/dockyardProtocol";

import { MAX_REMINDERS, type UnansweredOutcome } from "./questionRules.ts";

/** Keeps a reminder within one message; the next one lists the questions that did not fit. */
const MAX_QUESTIONS_PER_REMINDER = 10;
const QUOTED_QUESTION_MAX_CHARS = 500;
const LAST_MESSAGE_MAX_CHARS = 20_000;

export interface ReceivedQuestion {
  readonly id: string;
  readonly text: string;
  readonly askerTitle: string;
}

export interface AskedQuestion {
  readonly id: string;
  readonly text: string;
  readonly toThread: string;
  readonly toTitle: string | null;
}

export type QuestionOutcome =
  | { readonly type: "answered"; readonly text: string }
  | { readonly type: "dismissed"; readonly text: string }
  | UnansweredOutcome;

type Message = Pick<Delivery, "text" | "notice">;

const head = (text: string, maxChars: number) => {
  const characters = Array.from(text);
  return characters.length <= maxChars ? text : `${characters.slice(0, maxChars).join("")}…`;
};

const howToAnswer =
  "Answer with `t3_thread_answer` and the question ID; a normal reply does not reach the asking thread. If you cannot or should not answer, call it with `dismissed: true` and say why. If the tool is not in your list, find it with your tool search.";

const askerName = ({ askerTitle }: ReceivedQuestion) => `T3 thread ${JSON.stringify(askerTitle)}`;

export const askedName = ({ toThread, toTitle }: Pick<AskedQuestion, "toThread" | "toTitle">) =>
  toTitle === null ? `T3 thread ${toThread}` : `T3 thread ${JSON.stringify(toTitle)}`;

export const formatQuestion = (question: ReceivedQuestion): Message => ({
  text: `Question ${question.id} from the agent of ${askerName(question)}, not from the user. That thread waits for your answer:

${question.text}

${howToAnswer} T3 Code reminds you after every turn until you do.`,
});

export function formatReminder(questions: ReadonlyArray<ReceivedQuestion>): Message {
  const listed = questions.slice(0, MAX_QUESTIONS_PER_REMINDER);
  const count = questions.length === 1 ? "a question" : `${questions.length} questions`;
  const more =
    questions.length > listed.length
      ? `\n\n${questions.length - listed.length} more follow once these are answered.`
      : "";
  return {
    text: `Your turn ended without answering ${count} from other threads' agents, not from the user. Each asking thread is blocked until you answer.

${listed
  .map((question) => `Question ${question.id} from ${askerName(question)}:\n\n${question.text}`)
  .join("\n\n---\n\n")}${more}

${howToAnswer}`,
    notice: {
      outcome: "updated",
      summary:
        questions.length === 1
          ? "Another thread waits for an answer"
          : `Other threads wait for ${questions.length} answers`,
    },
  };
}

const youAsked = ({ text }: AskedQuestion) => `You asked: ${head(text, QUOTED_QUESTION_MAX_CHARS)}`;

const goOn =
  "You no longer wait for this question. Continue without the answer, or ask again if it is still worth it.";

const unansweredReason = (question: AskedQuestion, outcome: UnansweredOutcome) => {
  const name = askedName(question);
  switch (outcome.type) {
    case "closed":
      return `${name} will not answer your question (${question.id}): ${outcome.reason}`;
    case "gave-up":
      return `${name} did not answer your question (${question.id}) after ${MAX_REMINDERS} reminders.`;
    case "expired":
      return outcome.delivered
        ? `${name} did not answer your question (${question.id}) in time.`
        : `${name} never got your question (${question.id}): its machine was not connected to Dockyard 7 in time.`;
  }
};

export function formatOutcome(question: AskedQuestion, outcome: QuestionOutcome): Message {
  if (outcome.type === "answered" || outcome.type === "dismissed") {
    const answered = outcome.type === "answered";
    return {
      text: `${askedName(question)} ${answered ? "answered your question" : "dismissed your question without answering it"} (${question.id}).

${youAsked(question)}

${answered ? "Answer" : "Reason"}:

${outcome.text}`,
    };
  }
  const lastMessage =
    outcome.type === "gave-up" && outcome.lastMessage !== null
      ? `\n\nThe last message its agent wrote, which may hold the answer:\n\n${head(outcome.lastMessage, LAST_MESSAGE_MAX_CHARS)}`
      : "";
  return {
    text: `${unansweredReason(question, outcome)}

${youAsked(question)}${lastMessage}

${goOn}`,
    notice: { outcome: "failed", summary: "Question to another thread went unanswered" },
  };
}

/** What the asker's own machine says if Dockyard 7 has gone quiet by the deadline. */
export const formatUnreachable = (question: AskedQuestion) =>
  `No answer to your question (${question.id}) to ${askedName(question)} arrived in time, and Dockyard 7 could not be reached to learn why.

${youAsked(question)}

${goOn}`;
