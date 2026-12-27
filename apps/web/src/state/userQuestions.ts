import { useAtomValue } from "@effect/atom-react";
import { sortUserQuestions } from "@t3tools/client-runtime/user-question";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { UserQuestionRecord } from "@t3tools/contracts/userQuestion";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { serverEnvironment } from "./server";

export interface ScopedUserQuestion {
  readonly environmentId: EnvironmentId;
  readonly question: UserQuestionRecord;
}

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
