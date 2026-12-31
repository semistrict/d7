import { useAtomValue } from "@effect/atom-react";
import { sortUserQuestions } from "@t3tools/client-runtime/user-question";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { UserQuestionId, UserQuestionRecord } from "@t3tools/contracts/userQuestion";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { serverEnvironment } from "./server";

export interface ScopedUserQuestion {
  readonly environmentId: EnvironmentId;
  readonly question: UserQuestionRecord;
}

const EMPTY_USER_QUESTIONS: ReadonlyArray<UserQuestionRecord> = [];

const connectedEnvironmentIdsAtom = Atom.make((get) => {
  const ids: Array<EnvironmentId> = [];
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    const state = get(environmentCatalog.stateAtom(environmentId));
    if (AsyncResult.isSuccess(state) && state.value.phase === "connected") {
      ids.push(environmentId);
    }
  }
  return ids;
});

const userQuestionsForEnvironment = (environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ScopedUserQuestion> => {
    const result = get(serverEnvironment.userQuestionsLive({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(result)) return [];
    return result.value.map((question) => ({ environmentId, question }));
  });

const userQuestionsByEnvironmentIds = environmentAtomList(
  "user-questions-by-environments",
  userQuestionsForEnvironment,
);

const allUserQuestionsAtom = Atom.make((get): ReadonlyArray<ScopedUserQuestion> => {
  const ids = get(connectedEnvironmentIdsAtom);
  if (ids.length === 0) return [];
  const groups = get(userQuestionsByEnvironmentIds(environmentIdsKey(ids)));
  const combined = groups.flat();
  if (combined.length <= 1) return combined;
  const byId = new Map<string, ScopedUserQuestion>();
  for (const entry of combined) {
    byId.set(`${entry.environmentId}:${entry.question.id}`, entry);
  }
  const sorted = sortUserQuestions([...byId.values()].map((entry) => entry.question));
  const lookup = new Map<string, ScopedUserQuestion>();
  for (const entry of combined) {
    lookup.set(entry.question.id, entry);
  }
  return sorted.flatMap((question) => {
    const entry = lookup.get(question.id);
    return entry ? [entry] : [];
  });
});

export function useAllUserQuestions(): ReadonlyArray<ScopedUserQuestion> {
  return useAtomValue(allUserQuestionsAtom);
}

const userQuestionByIdAtom = Atom.family((key: string) =>
  Atom.make((get): ScopedUserQuestion | null => {
    const separator = key.indexOf("\0");
    if (separator === -1) return null;
    const preferredEnvironmentId = key.slice(0, separator);
    const questionId = key.slice(separator + 1);
    const all = get(allUserQuestionsAtom);
    let fallback: ScopedUserQuestion | null = null;
    for (const entry of all) {
      if (entry.question.id !== questionId) continue;
      if (!preferredEnvironmentId || entry.environmentId === preferredEnvironmentId) {
        return entry;
      }
      fallback ??= entry;
    }
    return fallback;
  }),
);

const NO_SCOPED_QUESTION_ATOM = Atom.make<ScopedUserQuestion | null>(null);

export function useUserQuestionById(
  questionId: string | null,
  preferredEnvironmentId?: EnvironmentId | null,
): ScopedUserQuestion | null {
  return useAtomValue(
    questionId === null
      ? NO_SCOPED_QUESTION_ATOM
      : userQuestionByIdAtom(`${preferredEnvironmentId ?? ""}\0${questionId}`),
  );
}

const EMPTY_THREAD_QUESTIONS_ATOM =
  Atom.make<ReadonlyArray<UserQuestionRecord>>(EMPTY_USER_QUESTIONS);

const threadUserQuestionsAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyArray<UserQuestionRecord> => {
    const separator = key.indexOf(":");
    if (separator === -1) return EMPTY_USER_QUESTIONS;
    const environmentId = key.slice(0, separator) as EnvironmentId;
    const threadId = key.slice(separator + 1) as ThreadId;
    const result = get(serverEnvironment.userQuestionsLive({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(result)) return EMPTY_USER_QUESTIONS;
    const matching = result.value.filter((question) => question.threadId === threadId);
    return matching.length === 0 ? EMPTY_USER_QUESTIONS : matching;
  }),
);

export function useThreadUserQuestions(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ReadonlyArray<UserQuestionRecord> {
  return useAtomValue(
    threadId === null
      ? EMPTY_THREAD_QUESTIONS_ATOM
      : threadUserQuestionsAtom(`${environmentId}:${threadId}`),
  );
}

const NO_QUESTION_RECORD_ATOM = Atom.make<UserQuestionRecord | null>(null);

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

export function useUserQuestionRecord(
  environmentId: EnvironmentId,
  questionId: UserQuestionId | null,
): UserQuestionRecord | null {
  return useAtomValue(
    questionId === null
      ? NO_QUESTION_RECORD_ATOM
      : userQuestionRecordAtom(`${environmentId}\0${questionId}`),
  );
}

const threadQuestionBadgeAtom = Atom.family((key: string) =>
  Atom.make((get): string => {
    const separator = key.indexOf(":");
    if (separator === -1) return "0:0";
    const environmentId = key.slice(0, separator) as EnvironmentId;
    const threadId = key.slice(separator + 1) as ThreadId;
    const result = get(serverEnvironment.userQuestionsLive({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(result)) return "0:0";
    let assumed = 0;
    let unanswered = 0;
    for (const question of result.value) {
      if (question.threadId !== threadId) continue;
      if (question.status === "assumed") assumed++;
      else if (question.status === "unanswered" || question.status === "awaiting_user")
        unanswered++;
    }
    return `${assumed}:${unanswered}`;
  }),
);

export function useThreadQuestionBadgeCounts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): { readonly assumed: number; readonly unanswered: number } {
  const encoded = useAtomValue(threadQuestionBadgeAtom(`${environmentId}:${threadId}`));
  const [assumedText, unansweredText] = encoded.split(":");
  return {
    assumed: Number(assumedText ?? 0),
    unanswered: Number(unansweredText ?? 0),
  };
}
