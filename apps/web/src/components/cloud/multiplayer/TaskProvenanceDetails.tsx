import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BotIcon,
  FileCode2Icon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  InfoIcon,
  MessageSquareIcon,
  UserIcon,
} from "lucide-react";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import type { WorkstreamTaskCheckoutSnapshot, WorkstreamTaskProvenance } from "./multiplayerApi";

function formatAgentModelSummary(agent: NonNullable<WorkstreamTaskProvenance["agent"]>): string {
  const parts = [agent.model];
  if (agent.effort) {
    parts.push(agent.effort);
  }
  return parts.join(" · ");
}

function totalDirtyCount(checkout: WorkstreamTaskCheckoutSnapshot): number {
  return (
    checkout.dirtyFiles.length ||
    checkout.stagedCount + checkout.unstagedCount + checkout.untrackedCount
  );
}

export function TaskProvenanceBadge({
  provenance,
}: {
  readonly provenance: WorkstreamTaskProvenance;
}) {
  const gt = useGT();
  const primaryCheckout = provenance.checkouts[0] ?? null;
  const dirtyCount =
    primaryCheckout && primaryCheckout.isDirty ? totalDirtyCount(primaryCheckout) : 0;

  return (
    <div
      data-task-provenance-badge="true"
      className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground"
    >
      {provenance.filedByKind === "agent" && provenance.agent ? (
        <Badge variant="info" size="sm">
          <BotIcon />
          <span>{formatAgentModelSummary(provenance.agent)}</span>
        </Badge>
      ) : (
        <Badge variant="secondary" size="sm">
          <UserIcon />
          <span>{provenance.controllingUserDisplayName}</span>
        </Badge>
      )}
      {provenance.filedByKind === "agent" ? (
        <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
          <DockyardMemberAvatar
            displayName={provenance.controllingUserDisplayName}
            avatarUrl={provenance.controllingUserAvatarUrl}
            size="xs"
            tone="info"
          />
          <span className="max-w-28 truncate">{provenance.controllingUserDisplayName}</span>
        </span>
      ) : null}
      {primaryCheckout?.repoFullName ? (
        <span className="max-w-36 truncate font-mono text-2xs text-muted-foreground">
          {primaryCheckout.repoFullName}
        </span>
      ) : null}
      {primaryCheckout?.branch ? (
        <Badge variant="outline" size="sm">
          <GitBranchIcon />
          <span className="max-w-28 truncate font-mono">{primaryCheckout.branch}</span>
        </Badge>
      ) : null}
      {primaryCheckout?.headSha ? (
        <span className="font-mono text-3xs text-muted-foreground">
          {primaryCheckout.headSha.slice(0, 7)}
        </span>
      ) : null}
      {primaryCheckout?.isDirty ? (
        <Badge variant="warning" size="sm">
          <AlertTriangleIcon />
          <span>
            {gt`Dirty (${plural(
              { count: dirtyCount },
              {
                one: part`${{ count: dirtyCount }} file`,
                other: part`${{ count: dirtyCount }} files`,
              },
            )})`}
          </span>
        </Badge>
      ) : null}
    </div>
  );
}

export function TaskProvenanceDetails({
  provenance,
  compact = false,
}: {
  readonly provenance: WorkstreamTaskProvenance;
  readonly compact?: boolean | undefined;
}) {
  const gt = useGT();
  const hasPopoverDetails =
    provenance.checkouts.length > 0 ||
    provenance.relevantPaths.length > 0 ||
    Boolean(provenance.source?.threadId) ||
    Boolean(provenance.agent);

  return (
    <div
      data-task-provenance-details="true"
      className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground"
    >
      <TaskProvenanceBadge provenance={provenance} />
      {!compact && provenance.relevantPaths.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          {provenance.relevantPaths.slice(0, 2).map((path) => (
            <code
              key={path}
              className="max-w-44 truncate rounded bg-muted px-1 py-0.5 font-mono text-3xs text-foreground/80"
            >
              {path}
            </code>
          ))}
          {provenance.relevantPaths.length > 2 ? (
            <span className="text-3xs text-muted-foreground">
              +{provenance.relevantPaths.length - 2}
            </span>
          ) : null}
        </div>
      ) : null}
      {!compact && provenance.source?.environmentId && provenance.source?.threadId ? (
        <Link
          to="/$environmentId/$threadId"
          params={{
            environmentId: provenance.source.environmentId,
            threadId: provenance.source.threadId,
          }}
          className="inline-flex items-center gap-1 text-2xs font-medium text-primary hover:underline"
        >
          <MessageSquareIcon aria-hidden="true" className="size-3 shrink-0" />
          <span className="max-w-36 truncate">
            {provenance.source.threadTitle?.trim() || gt`Source thread`}
          </span>
        </Link>
      ) : null}
      {hasPopoverDetails ? (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                type="button"
                size="icon-tiny"
                variant="ghost-muted"
                aria-label={gt`Inspect task provenance`}
              >
                <InfoIcon />
              </Button>
            }
          />
          <PopoverPopup
            align="start"
            side={compact ? "top" : "bottom"}
            width="md"
            padding="compact"
            data-task-provenance-popover="true"
          >
            <div className="flex flex-col gap-2.5 text-xs">
              <div className="flex items-center justify-between gap-2 border-b border-border pb-1.5">
                <span className="font-semibold text-foreground">
                  <T>Task provenance</T>
                </span>
                {provenance.filedByKind === "agent" ? (
                  <Badge variant="info" size="sm">
                    <BotIcon />
                    <T>Agent-filed</T>
                  </Badge>
                ) : (
                  <Badge variant="secondary" size="sm">
                    <UserIcon />
                    <T>Human-filed</T>
                  </Badge>
                )}
              </div>

              <div className="flex items-center gap-2">
                <DockyardMemberAvatar
                  displayName={provenance.controllingUserDisplayName}
                  avatarUrl={provenance.controllingUserAvatarUrl}
                  size="sm"
                  tone="info"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">
                    {provenance.controllingUserDisplayName}
                  </div>
                  {provenance.agent ? (
                    <div className="truncate text-2xs text-muted-foreground">
                      <T>
                        via <Var>{formatAgentModelSummary(provenance.agent)}</Var>
                      </T>
                      {provenance.agent.persistentAgentName
                        ? ` · ${provenance.agent.persistentAgentName}`
                        : ""}
                    </div>
                  ) : null}
                </div>
              </div>

              {provenance.source?.threadId ? (
                <div className="flex flex-col gap-1 border-t border-border/70 pt-2">
                  <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <T>Source thread</T>
                  </span>
                  {provenance.source.environmentId ? (
                    <Link
                      to="/$environmentId/$threadId"
                      params={{
                        environmentId: provenance.source.environmentId,
                        threadId: provenance.source.threadId,
                      }}
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
                    >
                      <MessageSquareIcon aria-hidden="true" className="size-3.5 shrink-0" />
                      <span className="truncate">
                        {provenance.source.threadTitle?.trim() || provenance.source.threadId}
                      </span>
                    </Link>
                  ) : (
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      {provenance.source.threadTitle?.trim() || provenance.source.threadId}
                    </span>
                  )}
                  {provenance.source.machineLabel ? (
                    <span className="text-2xs text-muted-foreground">
                      {provenance.source.machineLabel}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {provenance.checkouts.length > 0 ? (
                <div className="flex flex-col gap-1.5 border-t border-border/70 pt-2">
                  <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <T>Source checkouts</T>
                  </span>
                  {provenance.checkouts.map((checkout) => {
                    const dirtyCount = checkout.isDirty ? totalDirtyCount(checkout) : 0;
                    return (
                      <div
                        key={`${checkout.repoFullName ?? "repo"}:${checkout.remoteUrl ?? ""}:${checkout.branch ?? "branch"}:${checkout.headSha ?? ""}`}
                        className="flex flex-col gap-1 rounded-md border border-border/70 bg-muted/25 p-2 text-2xs"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          {checkout.repoFullName ? (
                            <span className="font-mono font-medium text-foreground">
                              {checkout.repoFullName}
                            </span>
                          ) : null}
                          {checkout.branch ? (
                            <Badge variant="outline" size="sm">
                              <GitBranchIcon />
                              <span className="font-mono">{checkout.branch}</span>
                            </Badge>
                          ) : null}
                          {checkout.headSha ? (
                            <span className="inline-flex items-center gap-0.5 font-mono text-muted-foreground">
                              <GitCommitHorizontalIcon aria-hidden="true" className="size-3" />
                              {checkout.headSha.slice(0, 7)}
                            </span>
                          ) : null}
                        </div>
                        {checkout.aheadCount > 0 || checkout.behindCount > 0 ? (
                          <div className="font-mono text-3xs text-muted-foreground">
                            {checkout.aheadCount > 0 ? `+${checkout.aheadCount} ` : ""}
                            {checkout.behindCount > 0 ? `-${checkout.behindCount}` : ""}
                          </div>
                        ) : null}
                        {checkout.isDirty ? (
                          <div className="flex flex-col gap-1 pt-0.5">
                            <div className="flex items-center gap-1 font-medium text-warning-foreground">
                              <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0" />
                              <span>
                                {gt`Dirty checkout (${plural(
                                  { count: dirtyCount },
                                  {
                                    one: part`${{ count: dirtyCount }} modified file`,
                                    other: part`${{ count: dirtyCount }} modified files`,
                                  },
                                )})`}
                              </span>
                            </div>
                            {checkout.dirtyFiles.length > 0 ? (
                              <div className="flex max-h-28 flex-col gap-0.5 overflow-y-auto rounded bg-background/80 p-1.5 font-mono text-3xs text-foreground/85">
                                {checkout.dirtyFiles.map((file) => (
                                  <span key={file} className="truncate">
                                    {file}
                                  </span>
                                ))}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {provenance.relevantPaths.length > 0 ? (
                <div className="flex flex-col gap-1 border-t border-border/70 pt-2">
                  <span className="inline-flex items-center gap-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <FileCode2Icon aria-hidden="true" className="size-3" />
                    <T>Relevant paths</T>
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {provenance.relevantPaths.map((path) => (
                      <code
                        key={path}
                        className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-foreground"
                      >
                        {path}
                      </code>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}
    </div>
  );
}
