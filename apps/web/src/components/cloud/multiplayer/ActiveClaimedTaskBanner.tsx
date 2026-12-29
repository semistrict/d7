import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { CheckCircle2Icon, Undo2Icon } from "lucide-react";
import { useState } from "react";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { completeWorkstreamTask, releaseWorkstreamTask } from "./multiplayerApi";
import { WorkstreamAvatar } from "./WorkstreamAvatar";
import { WorkstreamMarkdown } from "./WorkstreamMarkdown";
import {
  applyTaskUpdated,
  applyWorkstreamItemUpserted,
  useActiveClaimedTaskForThread,
} from "./multiplayerLiveStore";

function ActiveClaimedTaskBannerConnected({ threadId }: { readonly threadId: string }) {
  const gt = useGT();
  const claimedTask = useActiveClaimedTaskForThread(threadId);
  const [outcomeNote, setOutcomeNote] = useState("");
  const [busyAction, setBusyAction] = useState<"complete" | "release" | null>(null);

  if (!claimedTask) {
    return null;
  }

  const handleMarkDone = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (busyAction !== null) return;
    setBusyAction("complete");
    const result = await completeWorkstreamTask(claimedTask.workstreamId, claimedTask.item.id, {
      outcomeSummary: outcomeNote.trim() || undefined,
    });
    setBusyAction(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not complete task`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemUpserted(claimedTask.workstreamId, result.data.item, result.data.workstream);
    for (const activated of result.data.activatedTasks) {
      applyWorkstreamItemUpserted(claimedTask.workstreamId, activated, result.data.workstream);
    }
    setOutcomeNote("");
    const activatedCount = result.data.activatedTasks.length;
    if (activatedCount > 0) {
      const firstActivated = result.data.activatedTasks[0]!;
      toastManager.add({
        type: "success",
        title: gt`Completed "${{ title: claimedTask.item.title }}"`,
        description:
          activatedCount === 1
            ? gt`Next rollout step armed: "${{ title: firstActivated.title }}"`
            : gt`${plural(
                { count: activatedCount },
                {
                  one: part`${{ count: activatedCount }} downstream task armed`,
                  other: part`${{ count: activatedCount }} downstream tasks armed`,
                },
              )}`,
      });
    } else {
      toastManager.add({
        type: "success",
        title: gt`Completed "${{ title: claimedTask.item.title }}"`,
      });
    }
  };

  const handleRelease = async () => {
    if (busyAction !== null) return;
    setBusyAction("release");
    const result = await releaseWorkstreamTask(claimedTask.workstreamId, claimedTask.item.id);
    setBusyAction(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not release task`,
        description: result.error,
      });
      return;
    }
    applyTaskUpdated(result.data.task);
    applyWorkstreamItemUpserted(claimedTask.workstreamId, result.data.item, result.data.workstream);
    toastManager.add({
      type: "info",
      title: gt`Released "${{ title: claimedTask.item.title }}"`,
    });
  };

  return (
    <form
      onSubmit={(event) => void handleMarkDone(event)}
      data-active-claimed-task-banner="true"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info/30 bg-card px-3 py-2 text-xs shadow-xs"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <Badge variant="info" size="sm">
          <T>Claimed task</T>
        </Badge>
        <span className="max-w-56 truncate font-medium text-foreground">
          <WorkstreamMarkdown text={claimedTask.item.title} inline />
        </span>
        <Link
          to="/workstreams/$workstreamId"
          params={{ workstreamId: claimedTask.workstreamId }}
          className="inline-flex max-w-40 items-center gap-1 truncate text-2xs text-muted-foreground hover:text-foreground hover:underline"
        >
          <WorkstreamAvatar workstreamId={claimedTask.workstreamId} size={12} className="size-3" />
          <span className="truncate">{claimedTask.workstreamTitle}</span>
        </Link>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <div className="w-48">
          <Input
            size="compact"
            placeholder={gt`Optional outcome note…`}
            aria-label={gt`Outcome note`}
            disabled={busyAction !== null}
            value={outcomeNote}
            onChange={(event) => setOutcomeNote(event.target.value)}
          />
        </div>
        <Button
          type="submit"
          size="xs"
          variant="default"
          data-claimed-task-done="true"
          disabled={busyAction !== null}
          aria-busy={busyAction === "complete"}
        >
          {busyAction === "complete" ? <Spinner size="xs" /> : <CheckCircle2Icon />}
          <T>Mark done</T>
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-claimed-task-release="true"
          disabled={busyAction !== null}
          aria-busy={busyAction === "release"}
          onClick={() => void handleRelease()}
        >
          {busyAction === "release" ? <Spinner size="xs" /> : <Undo2Icon />}
          <T>Release</T>
        </Button>
      </div>
    </form>
  );
}

export function ActiveClaimedTaskBanner({ threadId }: { readonly threadId: string | null }) {
  const context = useDockyardContext();
  if (!context || !threadId) return null;
  return <ActiveClaimedTaskBannerConnected threadId={threadId} />;
}
