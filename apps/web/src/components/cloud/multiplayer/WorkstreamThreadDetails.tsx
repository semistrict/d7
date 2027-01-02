import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import type { WorkstreamHomeThread } from "@t3tools/client-runtime/workstreams";
import type {
  WorkstreamThreadFacts,
  WorkstreamThreadOverview,
  WorkstreamThreadTodo,
} from "@t3tools/contracts/workstreams";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  CircleDotIcon,
  CircleIcon,
  CpuIcon,
  FileDiffIcon,
  GitBranchIcon,
  HandIcon,
  HourglassIcon,
  LockIcon,
  MessageSquareIcon,
  TerminalIcon,
  UserIcon,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { DiffStatLabel } from "../../chat/DiffStatLabel";
import { PullRequestGlyph } from "../../pullRequest/pullRequestIcons";
import { PullRequestLink, ThreadLink } from "../../entityLinks/EntityLink";
import { PullRequestReviewDecisionGlyph } from "../../pullRequest/pullRequestPresentation";
import { RelativeTime } from "../../RelativeTime";
import { Button } from "../../ui/button";
import { useWorkstreamPullRequest } from "./useWorkstreamPullRequest";
import { WorkstreamItemTitle } from "./WorkstreamItemTitle";
import { RichText } from "../../RichText";
import {
  WorkstreamPullRequestChecks,
  WorkstreamPullRequestGlyph,
} from "./WorkstreamPullRequestGlyphs";

type Step = WorkstreamThreadTodo["steps"][number];

const STEP_PRESENTATION: Record<
  Step["status"],
  { readonly label: string | Msg; readonly Icon: LucideIcon; readonly iconClassName: string }
> = {
  pending: {
    label: msg({ context: "task step that has not started" })`Pending`,
    Icon: CircleIcon,
    iconClassName: "text-muted-foreground/40",
  },
  running: { label: msg("Running"), Icon: CircleDotIcon, iconClassName: "text-info-foreground" },
  completed: { label: msg("Completed"), Icon: CheckIcon, iconClassName: "text-success-foreground" },
};

const WAITING_ICONS: Record<WorkstreamThreadFacts["waitingOn"][number]["kind"], LucideIcon> = {
  "pull-request": PullRequestGlyph.pullRequest,
  subagent: BotIcon,
  command: TerminalIcon,
  other: HourglassIcon,
};

function Field({
  label,
  aside,
  children,
}: {
  readonly label: ReactNode;
  readonly aside?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-1">
      <h4 className="flex items-baseline gap-1.5 text-2xs font-medium text-muted-foreground">
        {label}
        {aside ? <span className="font-normal tabular-nums opacity-80">{aside}</span> : null}
      </h4>
      {children}
    </section>
  );
}

function IconLine({
  Icon,
  iconClassName,
  children,
}: {
  readonly Icon: LucideIcon;
  readonly iconClassName?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <li className="flex min-w-0 items-start gap-1.5">
      <Icon
        aria-hidden
        className={cn("mt-0.5 size-3 shrink-0 text-muted-foreground", iconClassName)}
      />
      <span className="min-w-0 flex-1 wrap-anywhere">{children}</span>
    </li>
  );
}

function At({ ms }: { readonly ms: number }) {
  return ms > 0 ? <RelativeTime timestamp={new Date(ms).toISOString()} /> : null;
}

function PullRequestLine({
  pullRequest,
  environmentIds,
}: {
  readonly pullRequest: NonNullable<
    WorkstreamHomeThread["thread"]["report"]
  >["pullRequests"][number];
  readonly environmentIds: ReadonlyArray<string>;
}) {
  const { linkProps } = useWorkstreamPullRequest(pullRequest, environmentIds);
  const { number, state, review } = pullRequest;
  const title = pullRequest.title ?? pullRequest.repository;
  return (
    <li className="flex min-w-0 items-center gap-1.5">
      <WorkstreamPullRequestGlyph pullRequest={pullRequest} className="size-3.5" />
      <PullRequestLink
        {...linkProps}
        className="flex min-w-0 flex-1 items-baseline gap-1 rounded-sm text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="min-w-0 truncate" dir={textDirection(title)}>
          {title}
        </span>
        <span className="shrink-0 text-muted-foreground tabular-nums">#{number}</span>
      </PullRequestLink>
      {state === "open" && review !== null ? (
        <PullRequestReviewDecisionGlyph decision={review} />
      ) : null}
      <WorkstreamPullRequestChecks pullRequest={pullRequest} />
    </li>
  );
}

/** What the thread asks, says and did, in the order someone catching up needs it. */
function Conversation({
  recap,
  overview,
}: {
  readonly recap: NonNullable<WorkstreamHomeThread["thread"]["report"]>["recap"];
  readonly overview: WorkstreamThreadOverview;
}) {
  const { headline, request, error, lastMessage, asked } = overview;
  const recapLines = [
    { key: "done", label: <T context="what a thread finished">Done</T>, text: recap?.done },
    { key: "next", label: <T context="what is left to do in a thread">Next</T>, text: recap?.next },
    { key: "blocked", label: <T>Blocked by</T>, text: recap?.blocked },
    { key: "needsUser", label: <T>Needs an answer</T>, text: recap?.needsUser },
  ].flatMap(({ text, ...line }) => (text && text !== headline ? [{ ...line, text }] : []));

  if (!request && !error && !lastMessage && !asked && recapLines.length === 0) {
    return (
      <p className="text-muted-foreground">
        <T>Its machine has not sent more about this thread yet.</T>
      </p>
    );
  }
  return (
    <>
      {request ? (
        <Field label={<T>Asks</T>}>
          {request.text ? <RichText text={request.text} className="text-xs" /> : null}
          {request.options.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5">
              {request.options.map((option, index) => (
                <li
                  // oxlint-disable-next-line react/no-array-index-key -- Two excerpts can read the same.
                  key={index}
                  dir={textDirection(option)}
                  className="rounded-md border border-border bg-background px-2 py-0.5 text-muted-foreground"
                >
                  {option}
                </li>
              ))}
            </ul>
          ) : null}
        </Field>
      ) : null}
      {error ? (
        <Field label={<T>Error</T>}>
          <RichText
            text={error}
            literal
            className="line-clamp-6 text-xs leading-normal text-destructive-foreground"
          />
        </Field>
      ) : null}
      {lastMessage ? (
        <Field label={<T>Last message</T>} aside={<At ms={lastMessage.at} />}>
          <div
            data-workstream-thread-last-message="true"
            className="max-h-64 overflow-y-auto rounded-md border border-border/60 bg-background px-3 py-2"
          >
            <RichText text={lastMessage.text} className="text-xs leading-relaxed" />
          </div>
        </Field>
      ) : null}
      {asked ? (
        <Field label={<T>Last asked</T>} aside={<At ms={asked.at} />}>
          <RichText
            text={asked.text}
            typed
            className="line-clamp-3 border-s-2 border-border ps-2 text-xs leading-normal text-muted-foreground"
          />
        </Field>
      ) : null}
      {recapLines.map(({ key, label, text }) => (
        <Field key={key} label={label}>
          <RichText text={text} className="text-xs leading-relaxed" />
        </Field>
      ))}
    </>
  );
}

/** Everything the cloud knows of a thread, shown where its row opens. */
export function WorkstreamThreadDetails({
  workstreamId,
  entry: { thread, overview, tasks },
  actions,
}: {
  readonly workstreamId: string;
  readonly entry: WorkstreamHomeThread;
  readonly actions: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const pullRequests = thread.report?.pullRequests ?? [];
  const environmentIds = thread.environmentId ? [thread.environmentId] : [];
  const { todo = null, waitingOn = [], changes = null, subagents = 0 } = overview ?? {};
  const hiddenSteps = todo ? todo.total - todo.steps.length : 0;
  return (
    <div className="flex flex-col gap-3 pe-3 pb-3 ps-8.5 pt-1 text-xs">
      <div className="grid gap-x-6 gap-y-3 @2xl/thread:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="flex min-w-0 flex-col gap-3">
          {overview ? (
            <Conversation recap={thread.report?.recap ?? null} overview={overview} />
          ) : (
            <p className="text-muted-foreground">
              <T>Its machine has not reported on this thread yet.</T>
            </p>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          {todo && todo.steps.length > 0 ? (
            <Field
              label={<T context="steps an agent planned for itself">Steps</T>}
              aside={`${todo.done}/${todo.total}`}
            >
              <ul className="flex flex-col gap-1">
                {todo.steps.map(({ text, status }, index) => {
                  const { label, Icon, iconClassName } = STEP_PRESENTATION[status];
                  return (
                    // oxlint-disable-next-line react/no-array-index-key -- Two steps can read the same.
                    <IconLine key={index} Icon={Icon} iconClassName={iconClassName}>
                      <span className={cn(status !== "running" && "text-muted-foreground")}>
                        <span className="sr-only">{m(label)}: </span>
                        {text}
                      </span>
                    </IconLine>
                  );
                })}
              </ul>
              {hiddenSteps > 0 ? (
                <p className="ps-4.5 text-2xs text-muted-foreground">
                  {gt`${plural(
                    { count: hiddenSteps },
                    {
                      one: part`${{ count: hiddenSteps }} more step`,
                      other: part`${{ count: hiddenSteps }} more steps`,
                    },
                  )}`}
                </p>
              ) : null}
            </Field>
          ) : null}
          {waitingOn.length > 0 ? (
            <Field label={<T>Waiting on</T>}>
              <ul className="flex flex-col gap-1">
                {waitingOn.map(({ kind, text, needsUser }, index) => (
                  <IconLine
                    // oxlint-disable-next-line react/no-array-index-key -- Two waits can read the same.
                    key={index}
                    Icon={needsUser ? HandIcon : WAITING_ICONS[kind]}
                    iconClassName={needsUser ? "text-warning-foreground" : undefined}
                  >
                    {text}
                  </IconLine>
                ))}
              </ul>
            </Field>
          ) : null}
          {tasks.length > 0 ? (
            <Field label={<T>Claimed tasks</T>}>
              <ul className="flex flex-col gap-1">
                {tasks.map((task) => (
                  <IconLine
                    key={task.source.type === "item" ? task.source.itemId : task.source.threadId}
                    Icon={CircleDotIcon}
                  >
                    <WorkstreamItemTitle line={task} workstreamId={workstreamId} />
                  </IconLine>
                ))}
              </ul>
            </Field>
          ) : null}
          {pullRequests.length > 0 ? (
            <Field label={<T>Pull requests</T>}>
              <ul className="flex flex-col gap-1">
                {pullRequests.map((pullRequest) => (
                  <PullRequestLine
                    key={pullRequest.url}
                    pullRequest={pullRequest}
                    environmentIds={environmentIds}
                  />
                ))}
              </ul>
            </Field>
          ) : null}
          <Field label={<T>About</T>}>
            <ul className="flex flex-col gap-1 text-muted-foreground">
              {thread.branch ? (
                <IconLine Icon={GitBranchIcon}>
                  <span dir="ltr">{thread.branch}</span>
                </IconLine>
              ) : null}
              {changes ? (
                <IconLine Icon={FileDiffIcon}>
                  {gt`${plural(
                    { count: changes.files },
                    {
                      one: part`Last changed ${{ files: formatDiffCount(changes.files) }} file`,
                      other: part`Last changed ${{ files: formatDiffCount(changes.files) }} files`,
                    },
                  )}`}{" "}
                  <DiffStatLabel
                    additions={changes.additions}
                    deletions={changes.deletions}
                    layout="inline"
                    className="text-2xs"
                  />
                </IconLine>
              ) : null}
              {overview?.model ? (
                <IconLine Icon={CpuIcon}>
                  <span dir="ltr">{overview.model}</span>
                </IconLine>
              ) : null}
              {subagents > 0 ? (
                <IconLine Icon={BotIcon}>
                  {gt`${plural(
                    { count: subagents },
                    {
                      one: part`${{ count: subagents }} subagent`,
                      other: part`${{ count: subagents }} subagents`,
                    },
                  )}`}
                </IconLine>
              ) : null}
              {thread.ownerDisplayName ? (
                <IconLine Icon={UserIcon}>
                  <bdi>{thread.ownerDisplayName}</bdi>
                </IconLine>
              ) : null}
              {thread.accessMode === "private" ? (
                <IconLine Icon={LockIcon}>
                  <T>Private</T>
                </IconLine>
              ) : null}
            </ul>
          </Field>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {thread.environmentId ? (
          <ThreadLink
            environmentId={thread.environmentId}
            threadId={thread.threadId}
            title={thread.title}
            render={
              <Button
                size="xs"
                variant="outline"
                render={
                  <Link
                    to="/$environmentId/$threadId"
                    params={{ environmentId: thread.environmentId, threadId: thread.threadId }}
                  />
                }
              />
            }
          >
            <MessageSquareIcon />
            <T>Open thread</T>
          </ThreadLink>
        ) : null}
        {actions}
      </div>
    </div>
  );
}
