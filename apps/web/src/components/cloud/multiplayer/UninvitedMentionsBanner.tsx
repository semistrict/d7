import { part, plural, T, useGT } from "gt-react";
import { PlusIcon, UserPlusIcon, UsersIcon, XIcon } from "lucide-react";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { Button } from "../../ui/button";
import { Spinner } from "../../ui/spinner";
import type { UninvitedMentionCandidate } from "./multiplayerApi";

function formatCandidatePrimaryLabel(candidate: UninvitedMentionCandidate): string {
  const handle = `@${candidate.handle.replace(/^@+/, "")}`;
  const cleanName = candidate.displayName.trim().replace(/^@+/, "");
  if (cleanName && cleanName.toLowerCase() !== candidate.handle.toLowerCase()) {
    return `${handle} (${cleanName})`;
  }
  return handle;
}

export function UninvitedMentionsBanner({
  targetKind,
  candidates,
  busy = false,
  canAdd = true,
  onAddAll,
  onAddSingle,
  onDismiss,
}: {
  readonly targetKind: "thread" | "workstream";
  readonly candidates: ReadonlyArray<UninvitedMentionCandidate>;
  readonly busy?: boolean | undefined;
  readonly canAdd?: boolean | undefined;
  readonly onAddAll?: ((candidates: ReadonlyArray<UninvitedMentionCandidate>) => void) | undefined;
  readonly onAddSingle?: ((candidate: UninvitedMentionCandidate) => void) | undefined;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  if (candidates.length === 0) return null;

  const first = candidates[0]!;
  const remainingCount = candidates.length - 1;
  const anyMissingAccess = candidates.some((candidate) => !candidate.hasAccess);
  const allMissingAccess = candidates.every((candidate) => !candidate.hasAccess);

  const summaryText = (() => {
    if (targetKind === "workstream") {
      if (candidates.length === 1) {
        return gt`${{ target: formatCandidatePrimaryLabel(first) }} was notified, but isn't a participant in this workstream yet.`;
      }
      return gt`${{ target: `@${first.handle}` }} and ${plural(
        { count: remainingCount },
        {
          one: part`${{ count: remainingCount }} other`,
          other: part`${{ count: remainingCount }} others`,
        },
      )} were notified, but aren't participants in this workstream yet.`;
    }

    if (allMissingAccess) {
      if (candidates.length === 1) {
        return gt`${{ target: formatCandidatePrimaryLabel(first) }} doesn't have access to this private thread yet.`;
      }
      return gt`${{ target: `@${first.handle}` }} and ${plural(
        { count: remainingCount },
        {
          one: part`${{ count: remainingCount }} other`,
          other: part`${{ count: remainingCount }} others`,
        },
      )} don't have access to this private thread yet.`;
    }

    if (!anyMissingAccess) {
      if (candidates.length === 1) {
        return gt`${{ target: formatCandidatePrimaryLabel(first) }} has view-only access and was notified.`;
      }
      return gt`${{ target: `@${first.handle}` }} and ${plural(
        { count: remainingCount },
        {
          one: part`${{ count: remainingCount }} other`,
          other: part`${{ count: remainingCount }} others`,
        },
      )} have view-only access and were notified.`;
    }

    return gt`${{ target: `@${first.handle}` }} and ${plural(
      { count: remainingCount },
      {
        one: part`${{ count: remainingCount }} other`,
        other: part`${{ count: remainingCount }} others`,
      },
    )} aren't collaborators on this thread yet.`;
  })();

  const primaryActionLabel = (() => {
    if (targetKind === "workstream") {
      return candidates.length === 1 ? gt`Add to workstream` : gt`Add all to workstream`;
    }
    if (anyMissingAccess) {
      return candidates.length === 1 ? gt`Add & notify` : gt`Add all & notify`;
    }
    return candidates.length === 1 ? gt`Add as collaborator` : gt`Add all as collaborators`;
  })();

  return (
    <div
      data-uninvited-mentions-banner="true"
      role="status"
      className="flex flex-col gap-2 rounded-xl border border-info/30 bg-info/8 px-3 py-2.5 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <UserPlusIcon aria-hidden="true" className="size-3.5 shrink-0 text-info-foreground" />
          <span className="min-w-0 text-foreground">{summaryText}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {canAdd && onAddAll ? (
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={busy}
              aria-busy={busy}
              onClick={() => onAddAll(candidates)}
            >
              {busy ? <Spinner size="xs" /> : null}
              {primaryActionLabel}
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            aria-label={gt`Dismiss`}
            onClick={onDismiss}
          >
            <XIcon />
            <T>Dismiss</T>
          </Button>
        </div>
      </div>

      {candidates.length > 1 && canAdd && onAddSingle ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {candidates.map((candidate) => (
            <button
              key={`${candidate.kind}:${candidate.id}`}
              type="button"
              disabled={busy}
              onClick={() => onAddSingle(candidate)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border bg-background/80 py-0.5 pr-2 pl-1 text-2xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-60"
            >
              {candidate.kind === "user" ? (
                <DockyardMemberAvatar
                  displayName={candidate.displayName}
                  avatarUrl={candidate.avatarUrl}
                  size="xs"
                  tone="info"
                />
              ) : (
                <span className="flex size-4 items-center justify-center rounded-full bg-secondary text-secondary-foreground">
                  <UsersIcon aria-hidden="true" className="size-2.5" />
                </span>
              )}
              <span>@{candidate.handle}</span>
              <PlusIcon aria-hidden="true" className="size-3 text-muted-foreground" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
