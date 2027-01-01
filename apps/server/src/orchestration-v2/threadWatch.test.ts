import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadWatch } from "@t3tools/contracts/threadWatch";
import * as DateTime from "effect/DateTime";

import {
  baselineObservation,
  evaluateThreadWatch,
  formatThreadWatchWake,
  type ThreadWatchTargetSnapshot,
} from "./threadWatch.ts";

const envId = EnvironmentId.make("environment:test");
const t1 = ThreadId.make("thread:worker-1");
const t2 = ThreadId.make("thread:worker-2");
const run1 = RunId.make("run:1");
const run2 = RunId.make("run:2");
const req1 = RuntimeRequestId.make("req:1");
const req2 = RuntimeRequestId.make("req:2");

const T0 = "2026-12-12T10:00:00.000Z";
const T0_MS = Date.parse(T0);

function makeSnapshot(
  overrides: Partial<ThreadWatchTargetSnapshot> & { readonly threadId: ThreadId },
): ThreadWatchTargetSnapshot {
  const title = overrides.title ?? `Worker ${overrides.threadId}`;
  return {
    title,
    link: `[${title}](t3-thread://v2/${envId}/${overrides.threadId})`,
    status: "running",
    latestRunId: run1,
    lastError: null,
    lastErrorClass: null,
    lastErrorCode: null,
    pendingBackgroundTasks: [],
    hasPendingBackgroundWork: false,
    pendingRequest: null,
    pendingRequestCount: 0,
    pendingRequestIds: [],
    pullRequests: [],
    latestAssistantSnippet: null,
    lastActivityAt: T0,
    settled: false,
    settledAt: null,
    archivedAt: null,
    deletedAt: null,
    group: null,
    ...overrides,
  };
}

describe("threadWatch evaluator", () => {
  it("stays quiet when nothing changed", () => {
    const snap = makeSnapshot({ threadId: t1, status: "running" });
    const watch: ThreadWatch = {
      startedAt: T0,
      target: { kind: "thread", threadId: t1, title: snap.title },
      observed: [baselineObservation(snap, T0)],
    };

    const result = evaluateThreadWatch({
      watch,
      snapshotsById: new Map([[t1, snap]]),
      groupMembers: [],
      nowMs: T0_MS + 30_000,
      environmentId: envId,
    });

    assert.deepEqual(result.reports, []);
    assert.isFalse(result.changedBaseline);
  });

  it("wakes with high-priority failure details when a run fails", () => {
    const initial = makeSnapshot({ threadId: t1, status: "running", latestRunId: run1 });
    const watch: ThreadWatch = {
      startedAt: T0,
      target: { kind: "thread", threadId: t1, title: initial.title },
      observed: [baselineObservation(initial, T0)],
    };

    const failed = makeSnapshot({
      threadId: t1,
      status: "failed",
      latestRunId: run1,
      lastError: "Safety filter aborted response",
      lastErrorClass: "provider_error",
      lastErrorCode: "safety_filter",
      latestAssistantSnippet: "Working on step 2 before abort",
    });

    const evaluated = evaluateThreadWatch({
      watch,
      snapshotsById: new Map([[t1, failed]]),
      groupMembers: [],
      nowMs: T0_MS + 60_000,
      environmentId: envId,
    });

    assert.equal(evaluated.reports.length, 1);
    assert.equal(evaluated.reports[0]!.changes[0]!.kind, "run-failed");
    const wake = formatThreadWatchWake(evaluated.reports, 1);
    assert.equal(wake.notification.outcome, "failed");
    assert.include(wake.text, "[safety_filter]");
    assert.include(wake.text, "Safety filter aborted response");
    assert.include(wake.text, "running -> failed");
    assert.include(wake.text, "t3_select with remove");

    // Re-evaluating the same failed state does not wake again.
    const second = evaluateThreadWatch({
      watch: evaluated.nextWatch!,
      snapshotsById: new Map([[t1, failed]]),
      groupMembers: [],
      nowMs: T0_MS + 120_000,
      environmentId: envId,
    });
    assert.deepEqual(second.reports, []);
  });

  it("distinguishes clean completion from completion with pending background work and wakes when background work finishes", () => {
    const initial = makeSnapshot({ threadId: t1, status: "running", latestRunId: run1 });
    const watch: ThreadWatch = {
      startedAt: T0,
      target: { kind: "thread", threadId: t1, title: initial.title },
      observed: [baselineObservation(initial, T0)],
    };

    const withBg = makeSnapshot({
      threadId: t1,
      status: "completed",
      latestRunId: run1,
      pendingBackgroundTasks: [
        {
          taskId: "pull-request-watch:github.com/acme/app#42",
          kind: "monitor",
          description: "Watching pull request #42",
          awaited: true,
        },
      ],
      hasPendingBackgroundWork: true,
    });

    const first = evaluateThreadWatch({
      watch,
      snapshotsById: new Map([[t1, withBg]]),
      groupMembers: [],
      nowMs: T0_MS + 60_000,
      environmentId: envId,
    });
    assert.equal(first.reports.length, 1);
    assert.deepEqual(first.reports[0]!.changes, [
      {
        kind: "run-completed",
        previousStatus: "running",
        runId: run1,
        hasPendingBackgroundWork: true,
        backgroundTaskDescriptions: ["Watching pull request #42"],
      },
    ]);
    const firstWake = formatThreadWatchWake(first.reports, 1);
    assert.include(firstWake.text, "still waiting on background tasks");

    const settled = makeSnapshot({
      threadId: t1,
      status: "completed",
      latestRunId: run1,
      pendingBackgroundTasks: [],
      hasPendingBackgroundWork: false,
    });
    const second = evaluateThreadWatch({
      watch: first.nextWatch!,
      snapshotsById: new Map([[t1, settled]]),
      groupMembers: [],
      nowMs: T0_MS + 120_000,
      environmentId: envId,
    });
    assert.equal(second.reports.length, 1);
    assert.equal(second.reports[0]!.changes[0]!.kind, "background-work-finished");
  });

  it("wakes when a pending request appears and again for a subsequent new request", () => {
    const initial = makeSnapshot({ threadId: t1, status: "running" });
    const watch: ThreadWatch = {
      startedAt: T0,
      target: { kind: "thread", threadId: t1, title: initial.title },
      observed: [baselineObservation(initial, T0)],
    };

    const asked = makeSnapshot({
      threadId: t1,
      status: "running",
      pendingRequest: {
        id: req1,
        kind: "user_input",
        createdAt: DateTime.makeUnsafe(T0_MS + 10_000),
        blocking: true,
      },
      pendingRequestCount: 1,
      pendingRequestIds: [req1],
    });
    const first = evaluateThreadWatch({
      watch,
      snapshotsById: new Map([[t1, asked]]),
      groupMembers: [],
      nowMs: T0_MS + 10_000,
      environmentId: envId,
    });
    assert.equal(first.reports.length, 1);
    assert.equal(first.reports[0]!.changes[0]!.kind, "pending-request");

    // Still pending -> no repeat wake.
    const repeat = evaluateThreadWatch({
      watch: first.nextWatch!,
      snapshotsById: new Map([[t1, asked]]),
      groupMembers: [],
      nowMs: T0_MS + 20_000,
      environmentId: envId,
    });
    assert.deepEqual(repeat.reports, []);

    // New request arrives -> wakes again.
    const secondAsk = makeSnapshot({
      threadId: t1,
      status: "running",
      pendingRequest: {
        id: req2,
        kind: "command",
        createdAt: DateTime.makeUnsafe(T0_MS + 30_000),
        blocking: true,
      },
      pendingRequestCount: 1,
      pendingRequestIds: [req2],
    });
    const next = evaluateThreadWatch({
      watch: repeat.nextWatch!,
      snapshotsById: new Map([[t1, secondAsk]]),
      groupMembers: [],
      nowMs: T0_MS + 30_000,
      environmentId: envId,
    });
    assert.equal(next.reports.length, 1);
    assert.equal(next.reports[0]!.changes[0]!.kind, "pending-request");
  });

  it("wakes when a PR is newly linked and skips already-linked PRs", () => {
    const initial = makeSnapshot({ threadId: t1, status: "running" });
    const watch: ThreadWatch = {
      startedAt: T0,
      target: { kind: "thread", threadId: t1, title: initial.title },
      observed: [baselineObservation(initial, T0)],
    };

    const linked = makeSnapshot({
      threadId: t1,
      status: "running",
      pullRequests: [
        {
          key: "github.com/acme/app#77",
          number: 77,
          url: "https://github.com/acme/app/pull/77",
          state: "open",
          isDraft: false,
          title: "Fix monitor",
        },
      ],
    });

    const first = evaluateThreadWatch({
      watch,
      snapshotsById: new Map([[t1, linked]]),
      groupMembers: [],
      nowMs: T0_MS + 10_000,
      environmentId: envId,
    });
    assert.equal(first.reports.length, 1);
    assert.equal(first.reports[0]!.changes[0]!.kind, "pull-request-linked");
    const wake = formatThreadWatchWake(first.reports, 1);
    assert.include(wake.text, "#77");
    assert.include(wake.text, "https://github.com/acme/app/pull/77");

    const repeat = evaluateThreadWatch({
      watch: first.nextWatch!,
      snapshotsById: new Map([[t1, linked]]),
      groupMembers: [],
      nowMs: T0_MS + 20_000,
      environmentId: envId,
    });
    assert.deepEqual(repeat.reports, []);
  });

  it("wakes once when a running thread exceeds stallAfterMinutes and resets when activity resumes", () => {
    const initial = makeSnapshot({ threadId: t1, status: "running", lastActivityAt: T0 });
    const watch: ThreadWatch = {
      startedAt: T0,
      target: { kind: "thread", threadId: t1, title: initial.title },
      stallAfterMinutes: 5,
      observed: [baselineObservation(initial, T0)],
    };

    const beforeThreshold = evaluateThreadWatch({
      watch,
      snapshotsById: new Map([[t1, initial]]),
      groupMembers: [],
      nowMs: T0_MS + 4 * 60_000,
      environmentId: envId,
    });
    assert.deepEqual(beforeThreshold.reports, []);

    const stalled = evaluateThreadWatch({
      watch: beforeThreshold.nextWatch!,
      snapshotsById: new Map([[t1, initial]]),
      groupMembers: [],
      nowMs: T0_MS + 6 * 60_000,
      environmentId: envId,
    });
    assert.equal(stalled.reports.length, 1);
    assert.equal(stalled.reports[0]!.changes[0]!.kind, "stalled");

    // Still stalled for same activity timestamp -> no repeat spam.
    const stillStalled = evaluateThreadWatch({
      watch: stalled.nextWatch!,
      snapshotsById: new Map([[t1, initial]]),
      groupMembers: [],
      nowMs: T0_MS + 12 * 60_000,
      environmentId: envId,
    });
    assert.deepEqual(stillStalled.reports, []);

    // Activity resumes -> stall marker resets, then later stall wakes again.
    const activeAgainAt = DateTime.formatIso(DateTime.makeUnsafe(T0_MS + 13 * 60_000));
    const activeAgain = makeSnapshot({
      threadId: t1,
      status: "running",
      lastActivityAt: activeAgainAt,
    });
    const resumed = evaluateThreadWatch({
      watch: stillStalled.nextWatch!,
      snapshotsById: new Map([[t1, activeAgain]]),
      groupMembers: [],
      nowMs: T0_MS + 13 * 60_000,
      environmentId: envId,
    });
    assert.deepEqual(resumed.reports, []);

    const stalledAgain = evaluateThreadWatch({
      watch: resumed.nextWatch!,
      snapshotsById: new Map([[t1, activeAgain]]),
      groupMembers: [],
      nowMs: T0_MS + 19 * 60_000,
      environmentId: envId,
    });
    assert.equal(stalledAgain.reports.length, 1);
    assert.equal(stalledAgain.reports[0]!.changes[0]!.kind, "stalled");
  });

  it("orders failures before completions when coalescing multiple threads in one wake", () => {
    const completed = makeSnapshot({
      threadId: t1,
      title: "Alpha",
      status: "completed",
      latestRunId: run1,
    });
    const failed = makeSnapshot({
      threadId: t2,
      title: "Beta",
      status: "failed",
      latestRunId: run2,
      lastError: "Rate limited",
    });

    const wake = formatThreadWatchWake(
      [
        {
          threadId: t1,
          title: completed.title,
          link: completed.link,
          status: "completed",
          latestRunId: run1,
          pendingRequestCount: 0,
          pullRequests: [],
          latestAssistantSnippet: null,
          changes: [
            {
              kind: "run-completed",
              previousStatus: "running",
              runId: run1,
              hasPendingBackgroundWork: false,
              backgroundTaskDescriptions: [],
            },
          ],
        },
        {
          threadId: t2,
          title: failed.title,
          link: failed.link,
          status: "failed",
          latestRunId: run2,
          pendingRequestCount: 0,
          pullRequests: [],
          latestAssistantSnippet: null,
          changes: [
            {
              kind: "run-failed",
              previousStatus: "running",
              runId: run2,
              error: "Rate limited",
              errorClass: null,
              errorCode: null,
            },
          ],
        },
      ],
      2,
    );

    assert.equal(wake.notification.outcome, "failed");
    assert.isBelow(wake.text.indexOf("Beta"), wake.text.indexOf("Alpha"));
    assert.deepEqual(wake.watchedThreadIds, [t2, t1]);
  });

  it("drops an individual watch when the target thread is archived or deleted", () => {
    const initial = makeSnapshot({ threadId: t1, status: "running" });
    const watch: ThreadWatch = {
      startedAt: T0,
      target: { kind: "thread", threadId: t1, title: initial.title },
      observed: [baselineObservation(initial, T0)],
    };

    const archived = makeSnapshot({
      threadId: t1,
      status: "running",
      archivedAt: DateTime.makeUnsafe(T0_MS + 5_000),
    });
    const archivedResult = evaluateThreadWatch({
      watch,
      snapshotsById: new Map([[t1, archived]]),
      groupMembers: [],
      nowMs: T0_MS + 5_000,
      environmentId: envId,
    });
    assert.isNull(archivedResult.nextWatch);
    assert.equal(archivedResult.reports[0]!.changes[0]!.kind, "target-archived");

    const deletedResult = evaluateThreadWatch({
      watch,
      snapshotsById: new Map(),
      groupMembers: [],
      nowMs: T0_MS + 5_000,
      environmentId: envId,
    });
    assert.isNull(deletedResult.nextWatch);
    assert.equal(deletedResult.reports[0]!.changes[0]!.kind, "target-deleted");
  });
});
