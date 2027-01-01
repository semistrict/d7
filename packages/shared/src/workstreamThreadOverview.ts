import {
  isWorkstreamThreadClosedStatus,
  type WorkstreamThreadFacts,
  type WorkstreamThreadOverview,
  type WorkstreamThreadReport,
  type WorkstreamThreadState,
  type WorkstreamThreadStatus,
} from "@t3tools/contracts/workstreams";

const MAX_HEADLINE_CHARS = 280;
/** A thread nobody works in anymore keeps a shorter one, since a workstream gathers many of them. */
const MAX_CLOSED_MESSAGE_CHARS = 300;

/** The statuses that an upload may say more precisely, by what it says. */
const STATUSES_OF: Partial<Record<WorkstreamThreadState, ReadonlyArray<WorkstreamThreadStatus>>> = {
  waiting: ["working"],
  "needs-action": ["working", "idle"],
  "usage-limit": ["working", "failed", "idle"],
  question: ["needs-user"],
  approval: ["needs-user"],
  "plan-ready": ["idle"],
  stopped: ["idle"],
};

const isFromRecap = (state: WorkstreamThreadState) =>
  state === "asks" || state === "blocked" || state === "paused";

/** Cuts a text at a word where it can, and closes a code block that the cut left open. */
export function excerpt(text: string, max: number): string {
  const whole = text.trim();
  if (whole.length <= max) return whole;
  const cut = whole.slice(0, max);
  const space = cut.search(/\s\S*$/);
  const kept = `${(space > max / 2 ? cut.slice(0, space) : cut.replace(/[\uD800-\uDBFF]$/, "")).trimEnd()}…`;
  return (kept.match(/^\s*```/gm)?.length ?? 0) % 2 === 0 ? kept : `${kept}\n\`\`\``;
}

/** The first line of Markdown that is prose, without its heading, list or quote mark. */
export function firstProseLine(markdown: string | null | undefined): string | null {
  let inCode = false;
  for (const raw of (markdown ?? "").split("\n")) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode || !/[\p{L}\p{N}]/u.test(line) || /^(\||!\[|<)/.test(line)) continue;
    return excerpt(line.replace(/^(?:(?:#{1,6}|>|[-*+]|\d+[.)])\s+)+/, ""), MAX_HEADLINE_CHARS);
  }
  return null;
}

function headlineOf(
  state: WorkstreamThreadState,
  { recap }: Pick<WorkstreamThreadReport, "recap">,
  facts: WorkstreamThreadFacts,
): string | null {
  const { since, request, waitingOn, error, todo, lastMessage } = facts;
  const said = () => firstProseLine(lastMessage?.text);
  switch (state) {
    case "question":
    case "approval":
      return firstProseLine(request?.text) ?? said();
    case "needs-user":
      return said();
    case "needs-action":
      return waitingOn.find(({ needsUser }) => needsUser)?.text ?? said();
    case "working": {
      // Anything older, like the recap, is from before this turn.
      const inThisTurn = lastMessage !== null && since !== null && lastMessage.at >= since;
      return (
        todo?.steps.find(({ status }) => status === "running")?.text ??
        (inThisTurn ? said() : null) ??
        recap?.next ??
        null
      );
    }
    case "waiting":
      return recap?.next ?? said() ?? waitingOn[0]?.text ?? null;
    case "failed":
      return recap?.blocked ?? firstProseLine(error) ?? said();
    case "usage-limit":
      return firstProseLine(error) ?? said();
    case "asks":
      return recap?.needsUser ?? said();
    case "blocked":
      return recap?.blocked ?? said();
    case "paused":
    case "stopped":
      return recap?.next ?? recap?.done ?? said();
    case "plan-ready":
    case "idle":
    case "settled":
    case "archived":
    case "moved":
    case "deleted":
      return recap?.done ?? said();
  }
}

/**
 * What to show of a thread. Its report is the authority: machines send it at once, while `facts`
 * come with the next upload, so facts about another state than the reported one are left out. An
 * earlier overview can stand in for the facts when only the report changed.
 */
export function threadOverviewOf(
  report: Pick<WorkstreamThreadReport, "status" | "finishedAt" | "recap">,
  facts: WorkstreamThreadFacts | null | undefined,
): WorkstreamThreadOverview {
  const { status, finishedAt, recap } = report;
  const uploaded = facts ? (isFromRecap(facts.state) ? "idle" : facts.state) : null;
  const fits =
    uploaded !== null && (uploaded === status || STATUSES_OF[uploaded]?.includes(status) === true);
  const known = fits ? uploaded : status;
  const atRest = known === "idle" || known === "stopped";
  const state: WorkstreamThreadState =
    atRest && recap?.needsUser
      ? "asks"
      : atRest && recap?.blocked
        ? "blocked"
        : known === "idle" && recap?.next
          ? "paused"
          : known;
  const isClosed = isWorkstreamThreadClosedStatus(status);
  const current: WorkstreamThreadFacts = {
    state,
    since: (atRest || isClosed ? finishedAt : null) ?? (fits ? (facts?.since ?? null) : null),
    request: fits ? (facts?.request ?? null) : null,
    waitingOn: fits && !isClosed ? (facts?.waitingOn ?? []) : [],
    limit: fits ? (facts?.limit ?? null) : null,
    error: fits ? (facts?.error ?? null) : null,
    todo: isClosed ? null : (facts?.todo ?? null),
    lastMessage:
      facts?.lastMessage && isClosed
        ? { ...facts.lastMessage, text: excerpt(facts.lastMessage.text, MAX_CLOSED_MESSAGE_CHARS) }
        : (facts?.lastMessage ?? null),
    asked: isClosed ? null : (facts?.asked ?? null),
    changes: facts?.changes ?? null,
    model: facts?.model ?? null,
    subagents: fits && !isClosed ? (facts?.subagents ?? 0) : 0,
  };
  return { ...current, headline: headlineOf(state, report, current) };
}
