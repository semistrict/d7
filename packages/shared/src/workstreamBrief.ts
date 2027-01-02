import type { ReportedPullRequest } from "@t3tools/contracts/dockyardProtocol";
import type {
  WorkstreamCoordinatorHandoff,
  WorkstreamTaskLink,
  WorkstreamThreadReport,
} from "@t3tools/contracts/workstreams";

const MAX_DONE_LINES = 8;

export interface BriefThread {
  readonly threadId: string;
  readonly title: string;
  readonly ownerDisplayName?: string | null;
  /** Only its owner can answer a thread. */
  readonly myRole?: string | null;
  readonly report?: WorkstreamThreadReport | null;
}

export interface BriefItem {
  readonly links?: readonly WorkstreamTaskLink[];
  readonly id: string;
  readonly kind: "task" | "check" | "note";
  readonly title: string;
  readonly status: string | null;
  readonly updatedAt: number;
  readonly claim?: { readonly displayName: string } | null;
  readonly completedAt?: number | null;
  readonly outcomeSummary?: string | null;
}

export type BriefReason =
  | "finished"
  | "working"
  | "paused"
  | "claimed"
  | "blocked"
  | "failed"
  | "check-failing"
  | "waits-for-owner"
  | "asks-you"
  | "in-review";

export interface BriefLine {
  readonly source:
    | { readonly type: "thread"; readonly threadId: string }
    | { readonly type: "item"; readonly itemId: string };
  readonly title: string;
  readonly reason: BriefReason;
  /** In the words of the agent or the person who did the work. */
  readonly detail: string | null;
  /** Whom it waits for or who has it, when that is not the reader. */
  readonly person: string | null;
}

/** Where a workstream stands, for one reader. */
export interface WorkstreamBrief {
  /** The latest first. */
  readonly done: ReadonlyArray<BriefLine>;
  readonly inProgress: ReadonlyArray<BriefLine>;
  readonly blocked: ReadonlyArray<BriefLine>;
  readonly needsYou: ReadonlyArray<BriefLine>;
}

/** Pass only threads that the reader may open. */
export function buildWorkstreamBrief(
  threads: ReadonlyArray<BriefThread>,
  items: ReadonlyArray<BriefItem>,
): WorkstreamBrief {
  const done: Array<BriefLine & { readonly at: number }> = [];
  const inProgress: Array<BriefLine> = [];
  const blocked: Array<BriefLine> = [];
  const needsYou: Array<BriefLine> = [];

  for (const { threadId, title, ownerDisplayName, myRole, report } of threads) {
    if (!report) continue;
    const { status, recap } = report;
    const isOwn = myRole === undefined || myRole === null || myRole === "owner";
    const line = (reason: BriefReason, detail: string | null | undefined): BriefLine => ({
      source: { type: "thread", threadId },
      title,
      reason,
      detail: detail ?? null,
      person: isOwn ? null : (ownerDisplayName ?? null),
    });
    const asks = (detail: string | null | undefined) =>
      isOwn
        ? needsYou.push(line("asks-you", detail))
        : blocked.push(line("waits-for-owner", detail));

    if (recap?.done) done.push({ ...line("finished", recap.done), at: report.finishedAt ?? 0 });
    switch (status) {
      case "working":
        // The rest of the recap is from before this turn, which may be what clears it.
        inProgress.push(line("working", recap?.next));
        break;
      case "needs-user":
        asks(null);
        break;
      case "failed":
        blocked.push(line("failed", recap?.blocked));
        break;
      case "idle":
        if (recap?.needsUser) asks(recap.needsUser);
        if (recap?.blocked) blocked.push(line("blocked", recap.blocked));
        if (recap?.next && !recap.needsUser && !recap.blocked) {
          inProgress.push(line("paused", recap.next));
        }
        break;
      case "settled":
        if (!recap?.done) done.push({ ...line("finished", null), at: report.finishedAt ?? 0 });
        break;
      case "archived":
      case "moved":
      case "deleted":
        break;
    }
  }

  for (const item of items) {
    const line = (reason: BriefReason, detail: string | null = null): BriefLine => ({
      source: { type: "item", itemId: item.id },
      title: item.title,
      reason,
      detail,
      person: item.claim?.displayName ?? null,
    });
    if (item.kind === "check") {
      if (item.status === "failing") blocked.push(line("check-failing"));
      continue;
    }
    if (item.kind !== "task") continue;
    if (item.status === "done") {
      done.push({
        ...line("finished", item.outcomeSummary?.trim() || null),
        at: item.completedAt ?? item.updatedAt,
      });
    } else if (item.links?.some((link) => link.relation === "blocked_by" && !link.done)) {
      blocked.push(
        line(
          "blocked",
          item.links
            .filter((link) => link.relation === "blocked_by" && !link.done)
            .map((link) => link.title)
            .join(", "),
        ),
      );
    } else if (item.status === "review") {
      needsYou.push(line("in-review"));
    } else if (item.status === "in_progress" || item.claim) {
      inProgress.push(line("claimed"));
    }
  }

  return {
    done: done
      .sort((a, b) => b.at - a.at)
      .slice(0, MAX_DONE_LINES)
      .map(({ at: _, ...line }) => line),
    inProgress,
    blocked,
    needsYou,
  };
}

export interface WorkstreamPullRequest extends ReportedPullRequest {
  readonly threads: ReadonlyArray<Pick<BriefThread, "threadId" | "title">>;
}

const STATE_ORDER = { open: 0, merged: 2, closed: 3 };

/** The pull requests of all threads, each once, with those still open first. */
export function workstreamPullRequests(
  threads: ReadonlyArray<BriefThread>,
): ReadonlyArray<WorkstreamPullRequest> {
  const byUrl = new Map<string, WorkstreamPullRequest>();
  for (const { threadId, title, report } of threads) {
    for (const pullRequest of report?.pullRequests ?? []) {
      const known = byUrl.get(pullRequest.url);
      byUrl.set(pullRequest.url, {
        // Threads can share one, and a thread whose machine never read it knows only its number.
        ...(known !== undefined && known.state !== null ? known : pullRequest),
        threads: [...(known?.threads ?? []), { threadId, title }],
      });
    }
  }
  const rank = ({ state }: ReportedPullRequest) => (state === null ? 1 : STATE_ORDER[state]);
  return [...byUrl.values()].sort((a, b) => rank(a) - rank(b) || b.number - a.number);
}

const REASONS: Record<BriefReason, (person: string | null) => string> = {
  finished: () => "",
  working: () => "working now",
  paused: () => "stopped, more to do",
  claimed: (person) => (person === null ? "in progress" : `in progress, ${person} has it`),
  blocked: () => "",
  failed: () => "its last turn failed",
  "check-failing": () => "check fails",
  "waits-for-owner": (person) => `waits for ${person ?? "its owner"}`,
  "asks-you": () => "waits for the user",
  "in-review": () => "ready for review",
};

const formatLine = ({ title, reason, detail, person }: BriefLine) => {
  const note = reason === "asks-you" && detail !== null ? "" : REASONS[reason](person);
  return `- ${title}${note === "" ? "" : ` (${note})`}${detail === null ? "" : `: ${detail}`}`;
};

const formatPullRequest = ({
  repository,
  number,
  title,
  url,
  state,
  isDraft,
  checks,
  review,
}: WorkstreamPullRequest) => {
  const facts = [
    state === "open" && isDraft ? "draft" : (state ?? "state unknown"),
    ...(state === "open" && checks !== null ? [`checks ${checks}`] : []),
    ...(state === "open" && review !== null ? [`review: ${review.replaceAll("-", " ")}`] : []),
  ];
  return `- ${repository}#${number}${title === null ? "" : ` ${title}`} (${facts.join(", ")}) ${url}`;
};

/** The brief as Markdown for whoever takes over, person or agent. */
export function formatWorkstreamHandoff(
  workstream: { readonly title: string; readonly goal: string },
  threads: ReadonlyArray<BriefThread>,
  items: ReadonlyArray<BriefItem>,
): string {
  const { done, inProgress, blocked, needsYou } = buildWorkstreamBrief(threads, items);
  const section = (heading: string, lines: ReadonlyArray<string>) =>
    lines.length === 0 ? [] : [`## ${heading}\n\n${lines.join("\n")}`];
  const goal = workstream.goal.trim();
  const sections = [
    ...section("Needs you", needsYou.map(formatLine)),
    ...section("Blocked", blocked.map(formatLine)),
    ...section("In progress", inProgress.map(formatLine)),
    ...section("Done", done.map(formatLine)),
    ...section("Pull requests", workstreamPullRequests(threads).map(formatPullRequest)),
  ];
  return [
    `# ${workstream.title}`,
    ...(goal === "" ? [] : [goal]),
    ...(sections.length === 0 ? ["Nothing has been reported yet."] : sections),
  ].join("\n\n");
}

/** The `<coordinator_handoff>` block of a new coordinator's prompt, or null with nothing to hand over. */
export function formatCoordinatorHandoff(
  handoff: WorkstreamCoordinatorHandoff | null | undefined,
): string | null {
  if (!handoff) return null;
  const sections: string[] = [];

  if (handoff.disconnectedMidTurn) {
    sections.push(
      "Warning: the previous coordinator went offline mid-turn. Inspect current workstream tasks, PRs, and linked threads before repeating any action.",
    );
  }

  if (handoff.previousThreadId && handoff.previousEnvironmentId) {
    const target = {
      environmentId: handoff.previousEnvironmentId,
      threadId: handoff.previousThreadId,
    };
    sections.push(
      `First read the previous coordinator's thread for its plan, decisions, and open questions: \`t3_thread_read\` with ${JSON.stringify(target)}. Page back until they are clear. A result with \`savedCopy\` comes from Dockyard 7 because that machine is unreachable, and says whether it is partial.`,
    );
  }

  if (handoff.recap) {
    const lines: string[] = ["Last turn recap:"];
    if (handoff.recap.done) lines.push(`- Done: ${handoff.recap.done}`);
    if (handoff.recap.next) lines.push(`- Next: ${handoff.recap.next}`);
    if (handoff.recap.blocked) lines.push(`- Blocked: ${handoff.recap.blocked}`);
    if (handoff.recap.needsUser) lines.push(`- Needs user: ${handoff.recap.needsUser}`);
    if (lines.length > 1) sections.push(lines.join("\n"));
  }

  if (handoff.unreadEvents.length > 0) {
    const lines = handoff.unreadEvents.map((evt) => `- #${evt.seq} [${evt.type}] ${evt.summary}`);
    const omitted = Math.max(
      0,
      handoff.latestEventSeq - handoff.lastAckedEventSeq - handoff.unreadEvents.length,
    );
    sections.push(
      `Unread workstream events since seq #${handoff.lastAckedEventSeq}${omitted > 0 ? ` (showing ${handoff.unreadEvents.length}; for full history call events({ sinceSeq: ${handoff.lastAckedEventSeq} }) on the workstream in d7_transact)` : ""}:\n${lines.join("\n")}`,
    );
  }

  if (sections.length === 0) return null;
  return `<coordinator_handoff>\n${sections.join("\n\n")}\n</coordinator_handoff>`;
}
