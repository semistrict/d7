import {
  isOwnWorkstreamThread,
  isWorkstreamThreadOwnerState,
  type WorkstreamHomeThread,
} from "@t3tools/client-runtime/workstreams";
import type { ReportedPullRequest } from "@t3tools/contracts/dockyardProtocol";
import type {
  WorkstreamThreadFacts,
  WorkstreamThreadOverview,
  WorkstreamThreadState,
  WorkstreamThreadTodo,
} from "@t3tools/contracts/workstreams";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import {
  ArchiveIcon,
  ArrowRightLeftIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleIcon,
  CircleStopIcon,
  CircleXIcon,
  GaugeIcon,
  HandIcon,
  HourglassIcon,
  ListChecksIcon,
  LockIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
  Trash2Icon,
  UnlinkIcon,
  type LucideIcon,
} from "lucide-react";
import { useId, type ComponentProps } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { useRelativeTimeState } from "~/hooks/useRelativeTimeState";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatUpcomingTimestamp } from "~/timestampFormat";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { PullRequestLink, ThreadLink } from "../../entityLinks/EntityLink";
import { useWorkstreamPullRequest } from "./useWorkstreamPullRequest";
import { RichText } from "../../RichText";
import {
  WorkstreamPullRequestChecks,
  WorkstreamPullRequestGlyph,
} from "./WorkstreamPullRequestGlyphs";
import { WorkstreamThreadDetails } from "./WorkstreamThreadDetails";

const MAX_PULL_REQUEST_CHIPS = 2;

const STATE_PRESENTATION: Record<
  WorkstreamThreadState,
  {
    readonly label: Msg | string;
    readonly variant: NonNullable<ComponentProps<typeof Badge>["variant"]>;
    readonly Icon: LucideIcon;
  }
> = {
  working: {
    label: msg({ context: "state of a thread" })`Working`,
    variant: "info",
    Icon: CircleDotIcon,
  },
  waiting: {
    label: msg({ context: "a thread waits for its background work" })`Waiting`,
    variant: "info",
    Icon: HourglassIcon,
  },
  "usage-limit": {
    label: msg({ context: "state of a thread" })`Usage limit`,
    variant: "warning",
    Icon: GaugeIcon,
  },
  question: {
    label: msg({ context: "a thread asks its user something" })`Question`,
    variant: "warning",
    Icon: MessageCircleQuestionIcon,
  },
  approval: {
    label: msg({ context: "state of a thread" })`Needs approval`,
    variant: "warning",
    Icon: ShieldQuestionIcon,
  },
  "needs-user": {
    label: msg({ context: "state of a thread" })`Needs an answer`,
    variant: "warning",
    Icon: HandIcon,
  },
  "needs-action": {
    label: msg({ context: "a thread waits until a person does something elsewhere" })`Needs action`,
    variant: "warning",
    Icon: HandIcon,
  },
  asks: {
    label: msg({ context: "state of a thread" })`Needs an answer`,
    variant: "warning",
    Icon: HandIcon,
  },
  "plan-ready": {
    label: msg({ context: "state of a thread" })`Plan ready`,
    variant: "warning",
    Icon: ListChecksIcon,
  },
  blocked: {
    label: msg({ context: "state of a thread" })`Blocked`,
    variant: "error",
    Icon: CircleAlertIcon,
  },
  failed: {
    label: msg({ context: "state of a thread" })`Failed`,
    variant: "error",
    Icon: CircleXIcon,
  },
  paused: {
    label: msg({ context: "a thread stopped before its work was finished" })`More to do`,
    variant: "secondary",
    Icon: CircleDashedIcon,
  },
  stopped: {
    label: msg({ context: "someone stopped a thread" })`Stopped`,
    variant: "secondary",
    Icon: CircleStopIcon,
  },
  idle: {
    label: msg({ context: "state of a thread" })`Idle`,
    variant: "secondary",
    Icon: CircleIcon,
  },
  settled: {
    label: msg({ context: "state of a thread" })`Settled`,
    variant: "secondary",
    Icon: CircleCheckIcon,
  },
  archived: {
    label: msg({ context: "state of a thread" })`Archived`,
    variant: "secondary",
    Icon: ArchiveIcon,
  },
  moved: {
    label: msg({ context: "a thread went to another machine" })`Moved`,
    variant: "secondary",
    Icon: ArrowRightLeftIcon,
  },
  deleted: {
    label: msg({ context: "state of a thread" })`Deleted`,
    variant: "secondary",
    Icon: Trash2Icon,
  },
};

function StateBadge({ state }: { readonly state: WorkstreamThreadState }) {
  const m = useMessages();
  const { label, variant, Icon } = STATE_PRESENTATION[state];
  return (
    <Badge variant={variant} size="sm" data-workstream-thread-state={state}>
      <Icon aria-hidden />
      {m(label)}
    </Badge>
  );
}

function Elapsed({ since }: { readonly since: number }) {
  const relative = useRelativeTimeState(new Date(since).toISOString());
  if (relative.status !== "relative") return null;
  return (
    <span className="min-w-7 text-end text-2xs text-muted-foreground tabular-nums">
      <span className="sr-only">{relative.label}</span>
      <span aria-hidden>{relative.value}</span>
    </span>
  );
}

function LimitNote({ limit }: { readonly limit: NonNullable<WorkstreamThreadFacts["limit"]> }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const when = formatUpcomingTimestamp(
    new Date(limit.resetsAt).toISOString(),
    timestampFormat,
    undefined,
    undefined,
    m,
  );
  return limit.resumes ? gt`Resumes ${{ when }}` : gt`Resets ${{ when }}`;
}

function StepProgress({ todo: { done, total } }: { readonly todo: WorkstreamThreadTodo }) {
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt`${{ done }} of ${{ total }} steps done`}
      className="flex items-center gap-1.5 text-2xs text-muted-foreground tabular-nums"
    >
      <span className="h-1 w-10 overflow-hidden rounded-full bg-muted-foreground/20">
        <span
          className="block h-full rounded-full bg-info"
          style={{ width: `${(done / total) * 100}%` }}
        />
      </span>
      {done}/{total}
    </span>
  );
}

function PullRequestChip({
  pullRequest,
  environmentId,
}: {
  readonly pullRequest: ReportedPullRequest;
  readonly environmentId: string | null;
}) {
  const { linkProps } = useWorkstreamPullRequest(
    pullRequest,
    environmentId === null ? [] : [environmentId],
  );
  return (
    <PullRequestLink
      {...linkProps}
      render={
        <Badge
          variant="outline"
          size="sm"
          render={<a href={pullRequest.url} target="_blank" rel="noopener noreferrer" />}
        />
      }
    >
      <WorkstreamPullRequestGlyph pullRequest={pullRequest} className="size-3" />
      <span className="tabular-nums">#{pullRequest.number}</span>
      <WorkstreamPullRequestChecks pullRequest={pullRequest} className="size-3" />
    </PullRequestLink>
  );
}

/** Whether the open row shows the headline again, in the longer text it was taken from. */
function detailsRepeatHeadline(
  { request, error, lastMessage, todo }: WorkstreamThreadOverview,
  headline: string,
): boolean {
  const line = headline.replace(/…$/, "");
  return [
    request?.text,
    error,
    lastMessage?.text,
    ...(todo?.steps ?? []).map(({ text }) => text),
  ].some((text) => text?.includes(line));
}

interface WorkstreamThreadRowProps {
  readonly workstreamId: string;
  readonly entry: WorkstreamHomeThread;
  readonly isExpanded: boolean;
  readonly onToggle: () => void;
  readonly canUnlink: boolean;
  readonly isUnlinking: boolean;
  readonly onUnlink: () => void;
}

/** A linked thread the viewer may not open. Only that it exists is known here. */
function PrivateThreadRow({
  canUnlink,
  isUnlinking,
  onUnlink,
}: Pick<WorkstreamThreadRowProps, "canUnlink" | "isUnlinking" | "onUnlink">) {
  const gt = useGT();
  return (
    <li className="flex min-h-9 items-center gap-1.5 px-3 py-1.5 text-xs text-muted-foreground">
      <LockIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        <T>Private thread</T>
      </span>
      {canUnlink ? (
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={isUnlinking}
          aria-label={gt`Unlink thread`}
          onClick={onUnlink}
        >
          <UnlinkIcon />
        </Button>
      ) : null}
    </li>
  );
}

function OpenableThreadRow({
  workstreamId,
  entry,
  isExpanded,
  onToggle,
  canUnlink,
  isUnlinking,
  onUnlink,
}: WorkstreamThreadRowProps) {
  const gt = useGT();
  const detailsId = useId();
  const { thread, overview } = entry;
  const { threadId, environmentId, ownerDisplayName } = thread;
  const title = thread.title?.trim() || threadId;
  const { headline = null, asked = null, todo = null, limit = null } = overview ?? {};
  const since = overview?.since ?? overview?.lastMessage?.at ?? null;
  const pullRequests = thread.report?.pullRequests ?? [];
  const hiddenPullRequests = pullRequests.length - MAX_PULL_REQUEST_CHIPS;
  const Chevron = isExpanded ? ChevronDownIcon : ChevronRightIcon;
  const owner =
    ownerDisplayName && !isOwnWorkstreamThread(thread)
      ? overview && isWorkstreamThreadOwnerState(overview.state)
        ? gt`Waits for ${{ person: ownerDisplayName }}`
        : ownerDisplayName
      : null;
  return (
    <li className="@container/thread" data-workstream-thread-row={threadId}>
      <div
        className={cn(
          "relative flex gap-2 px-3 py-2 text-xs transition-colors hover:bg-accent/40",
          isExpanded && "bg-accent/25",
        )}
      >
        <span className="flex h-5 shrink-0 items-center text-muted-foreground">
          <Chevron aria-hidden className="size-3.5" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1">
            <div className="flex min-h-5 min-w-0 flex-1 basis-56 flex-wrap items-center gap-x-2 gap-y-1 @lg/thread:flex-nowrap">
              <button
                type="button"
                aria-expanded={isExpanded}
                aria-controls={isExpanded ? detailsId : undefined}
                onClick={onToggle}
                dir={textDirection(title)}
                className="min-w-0 cursor-pointer truncate text-start font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
              >
                {title}
              </button>
              {thread.accessMode === "private" ? (
                <LockIcon
                  role="img"
                  aria-label={gt`Private`}
                  className="size-3 shrink-0 text-muted-foreground"
                />
              ) : null}
              {overview ? <StateBadge state={overview.state} /> : null}
              {limit ? (
                <span className="shrink-0 text-2xs text-muted-foreground">
                  <LimitNote limit={limit} />
                </span>
              ) : null}
              {owner ? (
                <span dir="auto" className="max-w-40 truncate text-2xs text-muted-foreground">
                  {owner}
                </span>
              ) : null}
            </div>
            <div className="relative z-10 flex min-h-5 shrink-0 items-center gap-2 pointer-events-none [&_a]:pointer-events-auto">
              {todo ? <StepProgress todo={todo} /> : null}
              {pullRequests.slice(0, MAX_PULL_REQUEST_CHIPS).map((pullRequest) => (
                <PullRequestChip
                  key={pullRequest.url}
                  pullRequest={pullRequest}
                  environmentId={environmentId}
                />
              ))}
              {hiddenPullRequests > 0 ? (
                <span className="text-2xs text-muted-foreground tabular-nums">
                  +{hiddenPullRequests}
                </span>
              ) : null}
              {since ? <Elapsed since={since} /> : null}
              {environmentId ? (
                <ThreadLink
                  environmentId={environmentId}
                  threadId={threadId}
                  title={title}
                  render={
                    <Button
                      size="icon-micro"
                      variant="ghost-muted"
                      render={
                        <Link to="/$environmentId/$threadId" params={{ environmentId, threadId }} />
                      }
                      aria-label={gt`Open thread`}
                    />
                  }
                >
                  <ArrowUpRightIcon />
                </ThreadLink>
              ) : null}
            </div>
          </div>
          {headline && !(isExpanded && overview && detailsRepeatHeadline(overview, headline)) ? (
            <div
              dir="auto"
              className={cn(
                "max-w-3xl leading-relaxed text-muted-foreground",
                !isExpanded && "line-clamp-2",
              )}
            >
              <RichText text={headline} inline inert />
            </div>
          ) : asked && !isExpanded ? (
            <p dir="auto" className="line-clamp-1 max-w-3xl text-muted-foreground">
              {gt`Asked: ${{ text: asked.text }}`}
            </p>
          ) : null}
        </div>
      </div>
      {isExpanded ? (
        <div id={detailsId} className="bg-accent/25">
          <WorkstreamThreadDetails
            workstreamId={workstreamId}
            entry={entry}
            actions={
              canUnlink ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  disabled={isUnlinking}
                  onClick={onUnlink}
                >
                  <UnlinkIcon />
                  <T>Unlink thread</T>
                </Button>
              ) : null
            }
          />
        </div>
      ) : null}
    </li>
  );
}

/** One line on where a thread is at, which opens in place to what the cloud knows of it. */
export function WorkstreamThreadRow(props: WorkstreamThreadRowProps) {
  return props.entry.thread.myRole === "none" ? (
    <PrivateThreadRow {...props} />
  ) : (
    <OpenableThreadRow {...props} />
  );
}
