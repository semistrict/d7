import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { describeThreadNeedingUser } from "./threadAlertSpeech";

const alert = {
  threadId: ThreadId.make("login"),
  title: "Fix login",
  status: "approval" as const,
  requestId: "request-1",
  lastError: null,
};

const briefing = (total: number, ...needsYou: ReadonlyArray<object>) =>
  JSON.stringify({ needsYou, counts: { needsYou: total } });

it("tells Orb exactly what the thread asks, and what only the app can answer", () => {
  const approval = describeThreadNeedingUser(
    alert,
    briefing(1, {
      threadId: "login",
      request: { kind: "approval", requestId: "request-1", asks: "git push" },
    }),
  );
  expect(approval).toContain('"asks":"git push"');
  expect(approval).toContain("never answer for them");

  const signIn = describeThreadNeedingUser(
    alert,
    briefing(1, { threadId: "login", request: { kind: "only_in_app", asks: "Sign in" } }),
  );
  expect(signIn).toContain("in the app");
});

it("stays quiet only when the request is known to be answered", () => {
  expect(describeThreadNeedingUser(alert, briefing(0))).toBeNull();
  // Unreadable, cut short, or a subagent's request that is listed under the subagent.
  for (const [seen, requestId] of [
    [null, "request-1"],
    [briefing(9), "request-1"],
    [briefing(0), null],
  ] as const) {
    expect(describeThreadNeedingUser({ ...alert, requestId }, seen)).toContain("brief_threads");
  }
});
