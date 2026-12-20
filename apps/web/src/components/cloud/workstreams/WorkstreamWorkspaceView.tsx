import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  BotIcon,
  CheckCircle2Icon,
  CircleDotIcon,
  CircleIcon,
  FileTextIcon,
  FolderGit2Icon,
  GitBranchIcon,
  GitForkIcon,
  LayersIcon,
  ListChecksIcon,
  MessageSquareTextIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UnlinkIcon,
  UsersIcon,
  XCircleIcon,
} from "lucide-react";
import { useEffect, useId, useState } from "react";
import { isElectron } from "~/env";
import { forkDockyardThread, hasDockyardOrgPermission } from "~/lib/dockyardApi";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import {
  createWorkstreamItem,
  createWorkstreamTrack,
  deleteWorkstream,
  deleteWorkstreamItem,
  unlinkWorkstreamTrack,
  updateWorkstream,
  updateWorkstreamItem,
  type WorkstreamCheckStatus,
  type WorkstreamItemRecord,
  type WorkstreamRecord,
  type WorkstreamStatus,
  type WorkstreamTaskStatus,
  type WorkstreamTrackRole,
  type WorkstreamTrackSummary,
} from "~/lib/workstreamsApi";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useProjects } from "~/state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SidebarInset } from "../../ui/sidebar";
import { Spinner } from "../../ui/spinner";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { WorkspacePageHeader } from "../../WorkspacePageHeader";
import { WorkstreamPeerAvatarStack } from "./WorkstreamPeerAvatarStack";
import {
  applyWorkstreamDeleted,
  applyWorkstreamItemDeleted,
  applyWorkstreamItemUpsert,
  applyWorkstreamRecord,
  applyWorkstreamTracksUpdated,
  popActivePresence,
  pushActivePresence,
  useBranchCollisions,
  useThreadAccess,
  useThreadAccessMap,
  useThreadViewers,
  useWorkstreamDetail,
  useWorkstreamViewers,
} from "./workstreamsLiveStore";

type ArtifactTab = "brief" | "tasks" | "checks" | "notes";

const ORG_WIDE_TEAM_VALUE = "__org_wide__";

const STATUS_OPTIONS: ReadonlyArray<{ readonly value: WorkstreamStatus; readonly label: string }> =
  [
    { value: "active", label: msg("Active") },
    { value: "paused", label: msg("Paused") },
    { value: "completed", label: msg("Completed") },
    { value: "archived", label: msg("Archived") },
  ];

const ROLE_OPTIONS: ReadonlyArray<{ readonly value: WorkstreamTrackRole; readonly label: string }> =
  [
    { value: "worker", label: msg("Implementation") },
    { value: "orchestrator", label: msg("Coordinator") },
    { value: "validator", label: msg("Validation") },
    { value: "research", label: msg("Research") },
  ];

const TASK_STATUS_CYCLE: ReadonlyArray<WorkstreamTaskStatus> = [
  "todo",
  "in_progress",
  "review",
  "done",
];

const CHECK_STATUS_CYCLE: ReadonlyArray<WorkstreamCheckStatus> = ["pending", "passing", "failing"];

function nextTaskStatus(current: string): WorkstreamTaskStatus {
  const index = TASK_STATUS_CYCLE.indexOf(current as WorkstreamTaskStatus);
  return TASK_STATUS_CYCLE[(index + 1) % TASK_STATUS_CYCLE.length]!;
}

function nextCheckStatus(current: string): WorkstreamCheckStatus {
  const index = CHECK_STATUS_CYCLE.indexOf(current as WorkstreamCheckStatus);
  return CHECK_STATUS_CYCLE[(index + 1) % CHECK_STATUS_CYCLE.length]!;
}

function renderTextWithMentions(text: string) {
  const parts = text.split(/(@[a-zA-Z0-9._-]+)/g);
  const segments: Array<{
    readonly key: string;
    readonly value: string;
    readonly mention: boolean;
  }> = [];
  let offset = 0;
  for (const segment of parts) {
    segments.push({
      key: `${offset}:${segment}`,
      value: segment,
      mention: segment.startsWith("@") && segment.length > 1,
    });
    offset += segment.length;
  }
  return segments.map((segment) =>
    segment.mention ? (
      <span
        key={segment.key}
        className="rounded-sm bg-info/12 px-1 font-medium text-info-foreground"
      >
        {segment.value}
      </span>
    ) : (
      <span key={segment.key}>{segment.value}</span>
    ),
  );
}

function TrackCard({
  track,
  canWriteThreads,
  forkingThreadId,
  onOpenTrack,
  onForkTrack,
  onUnlinkTrack,
}: {
  readonly track: WorkstreamTrackSummary;
  readonly canWriteThreads: boolean;
  readonly forkingThreadId: string | null;
  readonly onOpenTrack: (threadId: string) => void;
  readonly onForkTrack: (track: WorkstreamTrackSummary) => void;
  readonly onUnlinkTrack: (track: WorkstreamTrackSummary) => void;
}) {
  const gt = useGT();
  const viewers = useThreadViewers(track.threadId);
  const collisions = useBranchCollisions(track.projectId, track.branch, track.threadId);
  const liveAccess = useThreadAccess(track.threadId);

  const effectiveRole = liveAccess?.myRole ?? track.myRole;
  const ownerLabel = track.createdByName ?? liveAccess?.ownerDisplayName ?? null;
  const isReadOnlyTrack = effectiveRole === "view";
  const canUnlink =
    effectiveRole === "owner" ||
    effectiveRole === "collaborate" ||
    (effectiveRole === undefined && canWriteThreads);
  const isForking = forkingThreadId === track.threadId;

  const statusLower = track.status.toLowerCase();
  const dotClass = track.needsHuman
    ? "size-2 shrink-0 rounded-full bg-warning"
    : statusLower === "running" || statusLower === "active"
      ? "size-2 shrink-0 rounded-full bg-success"
      : statusLower === "error" || statusLower === "failed"
        ? "size-2 shrink-0 rounded-full bg-destructive"
        : "size-2 shrink-0 rounded-full bg-muted-foreground/50";

  return (
    <div className="group flex flex-col gap-2 rounded-lg border border-border bg-card p-3 transition-colors hover:border-ring/50 hover:bg-accent/30">
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={() => onOpenTrack(track.threadId)}
          className="flex min-w-0 flex-1 cursor-pointer flex-col gap-2 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <div className="flex w-full min-w-0 items-center gap-2">
            <span aria-hidden="true" className={dotClass} />
            <span className="truncate text-sm font-medium text-foreground">{track.title}</span>
            <ArrowUpRightIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover:opacity-100"
            />
          </div>

          <div className="flex w-full flex-wrap items-center gap-1.5">
            {effectiveRole === "owner" ? (
              <Badge variant="secondary" size="sm">
                <T>Yours</T>
              </Badge>
            ) : effectiveRole === "collaborate" ? (
              <Badge variant="info" size="sm">
                <T>Collaborator</T>
              </Badge>
            ) : effectiveRole === "view" ? (
              <Badge variant="outline" size="sm">
                <T>View only</T>
              </Badge>
            ) : null}
            {track.branch ? (
              <Badge variant="outline" size="sm">
                <GitBranchIcon />
                <span className="max-w-36 truncate font-mono">{track.branch}</span>
              </Badge>
            ) : null}
            {track.needsHuman ? (
              <Badge variant="warning" size="sm">
                <AlertTriangleIcon />
                <T>Needs Human</T>
              </Badge>
            ) : null}
            {collisions.length > 0 ? (
              <Badge
                variant="warning"
                size="sm"
                title={gt`Shares branch with ${{ title: collisions[0]!.title }}`}
              >
                <AlertTriangleIcon />
                <T>Branch collision</T>
              </Badge>
            ) : null}
            {ownerLabel ? (
              <span className="ml-auto truncate text-xs text-muted-foreground">{ownerLabel}</span>
            ) : null}
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <WorkstreamPeerAvatarStack peers={viewers} size="xs" maxVisible={3} />
          {isReadOnlyTrack && canWriteThreads ? (
            <Button
              size="icon-micro"
              variant="ghost-muted"
              disabled={forkingThreadId !== null}
              aria-label={gt`Fork thread into this workstream`}
              onClick={() => onForkTrack(track)}
            >
              {isForking ? <Spinner size="xs" /> : <GitForkIcon />}
            </Button>
          ) : null}
          {canUnlink ? (
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`Unlink thread from workstream`}
              onClick={() => onUnlinkTrack(track)}
            >
              <UnlinkIcon />
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function BriefEditorPane({ workstream }: { readonly workstream: WorkstreamRecord }) {
  const gt = useGT();
  const [editedGoal, setEditedGoal] = useState<string | null>(null);
  const [editedBrief, setEditedBrief] = useState<string | null>(null);
  const [editedBaseGoal, setEditedBaseGoal] = useState<string | null>(null);
  const [editedBaseBrief, setEditedBaseBrief] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const goalDraft = editedGoal ?? workstream.goal;
  const briefDraft = editedBrief ?? workstream.brief;
  const isDirty =
    (editedGoal !== null && editedGoal !== workstream.goal) ||
    (editedBrief !== null && editedBrief !== workstream.brief);
  const hasRemoteUpdate =
    isDirty &&
    ((editedBaseGoal !== null && editedBaseGoal !== workstream.goal) ||
      (editedBaseBrief !== null && editedBaseBrief !== workstream.brief));

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    const result = await updateWorkstream(workstream.id, {
      goal: goalDraft.trim(),
      brief: briefDraft,
    });
    setSaving(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not save brief`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamRecord(result.data.workstream);
    setEditedGoal(null);
    setEditedBrief(null);
    setEditedBaseGoal(null);
    setEditedBaseBrief(null);
    toastManager.add({
      type: "success",
      title: gt`Brief saved`,
    });
  };

  return (
    <div className="flex flex-col gap-4">
      {hasRemoteUpdate ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-info/30 bg-info/8 px-3 py-2 text-xs text-info-foreground">
          <span>
            <T>A teammate or agent updated this brief.</T>
          </span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setEditedGoal(null);
              setEditedBrief(null);
              setEditedBaseGoal(null);
              setEditedBaseBrief(null);
            }}
          >
            <T>Load latest</T>
          </Button>
        </div>
      ) : null}

      <div className="space-y-1.5">
        <label
          htmlFor="workstream-goal-input"
          className="block text-xs font-medium text-muted-foreground"
        >
          <T>Goal</T>
        </label>
        <Input
          id="workstream-goal-input"
          size="sm"
          value={goalDraft}
          onChange={(event) => {
            if (editedBaseGoal === null) {
              setEditedBaseGoal(workstream.goal);
              setEditedBaseBrief(workstream.brief);
            }
            setEditedGoal(event.target.value);
          }}
          placeholder={gt`Clear outcome statement for this workstream`}
        />
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="workstream-brief-textarea"
          className="block text-xs font-medium text-muted-foreground"
        >
          <T>Shared Brief</T>
        </label>
        <Textarea
          id="workstream-brief-textarea"
          rows={12}
          value={briefDraft}
          onChange={(event) => {
            if (editedBaseGoal === null) {
              setEditedBaseGoal(workstream.goal);
              setEditedBaseBrief(workstream.brief);
            }
            setEditedBrief(event.target.value);
          }}
          placeholder={gt`Architecture notes, constraints, links, and shared context for humans and agents…`}
        />
      </div>

      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">
          {isDirty ? <T>Unsaved changes</T> : <T>Synced with your team</T>}
        </span>
        <Button size="sm" onClick={() => void handleSave()} disabled={saving || !isDirty}>
          {saving ? <Spinner size="xs" /> : null}
          <T>Save Brief</T>
        </Button>
      </div>
    </div>
  );
}

function AuthorTag({ author }: { readonly author: WorkstreamItemRecord["author"] }) {
  const gt = useGT();
  if (!author) return null;
  if (author.kind === "agent") {
    return (
      <Badge variant="info" size="sm">
        <BotIcon />
        <span>{author.displayName || gt`Agent`}</span>
      </Badge>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
      <DockyardMemberAvatar
        displayName={author.displayName}
        avatarUrl={author.avatarUrl}
        size="xs"
      />
      <span className="max-w-28 truncate">{author.displayName}</span>
    </span>
  );
}

function TasksPane({
  workstream,
  tasks,
  onOpenTrack,
  onLaunchTaskTrack,
  launchingTaskId,
}: {
  readonly workstream: WorkstreamRecord;
  readonly tasks: ReadonlyArray<WorkstreamItemRecord>;
  readonly onOpenTrack: (threadId: string) => void;
  readonly onLaunchTaskTrack: (task: WorkstreamItemRecord) => void;
  readonly launchingTaskId: string | null;
}) {
  const gt = useGT();
  const [newTitle, setNewTitle] = useState("");
  const [adding, setAdding] = useState(false);

  const handleAddTask = async () => {
    const trimmed = newTitle.trim();
    if (!trimmed || adding) return;
    setAdding(true);
    const result = await createWorkstreamItem(workstream.id, {
      kind: "task",
      title: trimmed,
      status: "todo",
    });
    setAdding(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not add task`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemUpsert(workstream.id, result.data.item);
    setNewTitle("");
  };

  const handleCycleStatus = async (item: WorkstreamItemRecord) => {
    const nextStatus = nextTaskStatus(item.status);
    const result = await updateWorkstreamItem(workstream.id, item.id, { status: nextStatus });
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update task`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemUpsert(workstream.id, result.data.item);
  };

  const handleDelete = async (item: WorkstreamItemRecord) => {
    const result = await deleteWorkstreamItem(workstream.id, item.id);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete task`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemDeleted(workstream.id, item.id);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Input
          size="sm"
          value={newTitle}
          onChange={(event) => setNewTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void handleAddTask();
            }
          }}
          placeholder={gt`Add a task to the plan…`}
        />
        <Button
          size="sm"
          onClick={() => void handleAddTask()}
          disabled={adding || !newTitle.trim()}
        >
          {adding ? <Spinner size="xs" /> : <PlusIcon />}
          <T>Add</T>
        </Button>
      </div>

      {tasks.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
          <T>No tasks yet. Add tasks above or start a coordinator to break down the plan.</T>
        </div>
      ) : (
        <div className="space-y-2">
          {tasks.map((task) => {
            const statusVariant =
              task.status === "done"
                ? "success"
                : task.status === "in_progress"
                  ? "info"
                  : task.status === "review"
                    ? "warning"
                    : "outline";
            const statusLabel =
              task.status === "done"
                ? gt`Done`
                : task.status === "in_progress"
                  ? gt`In Progress`
                  : task.status === "review"
                    ? gt`Review`
                    : gt`To Do`;
            return (
              <div
                key={task.id}
                className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <button
                      type="button"
                      onClick={() => void handleCycleStatus(task)}
                      aria-label={gt`Advance status for ${{ title: task.title }}`}
                      className="mt-0.5 shrink-0 cursor-pointer text-muted-foreground transition-colors hover:text-foreground"
                    >
                      {task.status === "done" ? (
                        <CheckCircle2Icon className="size-4 text-success-foreground" />
                      ) : task.status === "in_progress" || task.status === "review" ? (
                        <CircleDotIcon className="size-4 text-info-foreground" />
                      ) : (
                        <CircleIcon className="size-4" />
                      )}
                    </button>
                    <div className="min-w-0">
                      <div
                        className={
                          task.status === "done"
                            ? "text-sm font-medium text-muted-foreground line-through"
                            : "text-sm font-medium text-foreground"
                        }
                      >
                        {task.title}
                      </div>
                      {task.body ? (
                        <p className="mt-0.5 whitespace-pre-wrap text-xs text-muted-foreground">
                          {task.body}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Badge
                      variant={statusVariant}
                      size="sm"
                      render={<button type="button" onClick={() => void handleCycleStatus(task)} />}
                    >
                      {statusLabel}
                    </Badge>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Delete task`}
                      onClick={() => void handleDelete(task)}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pl-6">
                  <div className="flex items-center gap-2">
                    <AuthorTag author={task.author} />
                  </div>
                  <div className="flex items-center gap-1.5">
                    {task.threadId ? (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => onOpenTrack(task.threadId!)}
                      >
                        <ArrowUpRightIcon />
                        <T>Open Thread</T>
                      </Button>
                    ) : (
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={launchingTaskId === task.id}
                        onClick={() => onLaunchTaskTrack(task)}
                      >
                        {launchingTaskId === task.id ? <Spinner size="xs" /> : <PlayIcon />}
                        <T>Claim &amp; start</T>
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ChecksPane({
  workstream,
  checks,
}: {
  readonly workstream: WorkstreamRecord;
  readonly checks: ReadonlyArray<WorkstreamItemRecord>;
}) {
  const gt = useGT();
  const [newTitle, setNewTitle] = useState("");
  const [adding, setAdding] = useState(false);
  const [editingEvidenceId, setEditingEvidenceId] = useState<string | null>(null);
  const [evidenceDraft, setEvidenceDraft] = useState("");

  const handleAddCheck = async () => {
    const trimmed = newTitle.trim();
    if (!trimmed || adding) return;
    setAdding(true);
    const result = await createWorkstreamItem(workstream.id, {
      kind: "check",
      title: trimmed,
      status: "pending",
    });
    setAdding(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not add validation check`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemUpsert(workstream.id, result.data.item);
    setNewTitle("");
  };

  const handleCycleStatus = async (item: WorkstreamItemRecord) => {
    const nextStatus = nextCheckStatus(item.status);
    const result = await updateWorkstreamItem(workstream.id, item.id, { status: nextStatus });
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update check`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemUpsert(workstream.id, result.data.item);
  };

  const handleSaveEvidence = async (item: WorkstreamItemRecord) => {
    const result = await updateWorkstreamItem(workstream.id, item.id, {
      evidence: evidenceDraft.trim() || null,
    });
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not save evidence`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemUpsert(workstream.id, result.data.item);
    setEditingEvidenceId(null);
  };

  const handleDelete = async (item: WorkstreamItemRecord) => {
    const result = await deleteWorkstreamItem(workstream.id, item.id);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete check`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemDeleted(workstream.id, item.id);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Input
          size="sm"
          value={newTitle}
          onChange={(event) => setNewTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void handleAddCheck();
            }
          }}
          placeholder={gt`Add an acceptance criterion or verification check…`}
        />
        <Button
          size="sm"
          onClick={() => void handleAddCheck()}
          disabled={adding || !newTitle.trim()}
        >
          {adding ? <Spinner size="xs" /> : <PlusIcon />}
          <T>Add</T>
        </Button>
      </div>

      {checks.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
          <T>
            No validation checks yet. Define acceptance criteria that agents and teammates verify
            independently.
          </T>
        </div>
      ) : (
        <div className="space-y-2">
          {checks.map((check) => {
            const statusVariant =
              check.status === "passing"
                ? "success"
                : check.status === "failing"
                  ? "error"
                  : "outline";
            const statusLabel =
              check.status === "passing"
                ? gt`Passing`
                : check.status === "failing"
                  ? gt`Failing`
                  : gt`Pending`;
            const isEditingEvidence = editingEvidenceId === check.id;
            return (
              <div
                key={check.id}
                className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <button
                      type="button"
                      onClick={() => void handleCycleStatus(check)}
                      aria-label={gt`Toggle check status for ${{ title: check.title }}`}
                      className="mt-0.5 shrink-0 cursor-pointer text-muted-foreground hover:text-foreground"
                    >
                      {check.status === "passing" ? (
                        <CheckCircle2Icon className="size-4 text-success-foreground" />
                      ) : check.status === "failing" ? (
                        <XCircleIcon className="size-4 text-destructive-foreground" />
                      ) : (
                        <CircleIcon className="size-4" />
                      )}
                    </button>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-foreground">{check.title}</div>
                      {check.body ? (
                        <p className="mt-0.5 whitespace-pre-wrap text-xs text-muted-foreground">
                          {check.body}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Badge
                      variant={statusVariant}
                      size="sm"
                      render={
                        <button type="button" onClick={() => void handleCycleStatus(check)} />
                      }
                    >
                      {statusLabel}
                    </Badge>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Delete check`}
                      onClick={() => void handleDelete(check)}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                </div>

                {isEditingEvidence ? (
                  <div className="flex flex-col gap-2 pl-6">
                    <Textarea
                      size="sm"
                      rows={2}
                      value={evidenceDraft}
                      onChange={(event) => setEvidenceDraft(event.target.value)}
                      placeholder={gt`Paste command output, test summary, or verification link…`}
                    />
                    <div className="flex items-center gap-1.5">
                      <Button size="xs" onClick={() => void handleSaveEvidence(check)}>
                        <T>Save Evidence</T>
                      </Button>
                      <Button size="xs" variant="ghost" onClick={() => setEditingEvidenceId(null)}>
                        <T>Cancel</T>
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2 pl-6">
                    {check.evidence ? (
                      <div className="min-w-0 flex-1 rounded-md bg-muted/60 px-2 py-1 font-mono text-xs text-muted-foreground">
                        {check.evidence}
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        <T>No evidence recorded</T>
                      </span>
                    )}
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => {
                        setEditingEvidenceId(check.id);
                        setEvidenceDraft(check.evidence ?? "");
                      }}
                    >
                      {check.evidence ? <T>Edit evidence</T> : <T>Add evidence</T>}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function NotesPane({
  workstream,
  notes,
}: {
  readonly workstream: WorkstreamRecord;
  readonly notes: ReadonlyArray<WorkstreamItemRecord>;
}) {
  const gt = useGT();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [adding, setAdding] = useState(false);

  const handleAddNote = async () => {
    const trimmedTitle = title.trim();
    const trimmedBody = body.trim();
    if ((!trimmedTitle && !trimmedBody) || adding) return;
    setAdding(true);
    const result = await createWorkstreamItem(workstream.id, {
      kind: "note",
      title: trimmedTitle || trimmedBody.slice(0, 80),
      body: trimmedBody,
      status: "open",
    });
    setAdding(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not post note`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemUpsert(workstream.id, result.data.item);
    setTitle("");
    setBody("");
  };

  const handleDelete = async (item: WorkstreamItemRecord) => {
    const result = await deleteWorkstreamItem(workstream.id, item.id);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete note`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamItemDeleted(workstream.id, item.id);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="space-y-2 rounded-lg border border-border bg-card p-3">
        <Input
          size="compact"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={gt`Decision or finding title (optional)`}
        />
        <Textarea
          size="sm"
          rows={2}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          placeholder={gt`Record a decision, handoff note, or @mention a teammate…`}
        />
        <div className="flex justify-end">
          <Button
            size="xs"
            onClick={() => void handleAddNote()}
            disabled={adding || (!title.trim() && !body.trim())}
          >
            {adding ? <Spinner size="xs" /> : <PlusIcon />}
            <T>Post Note</T>
          </Button>
        </div>
      </div>

      {notes.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
          <T>No notes or decisions yet. Share findings and decisions with teammates and agents.</T>
        </div>
      ) : (
        <div className="space-y-2">
          {notes.map((note) => (
            <div
              key={note.id}
              className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">
                    {renderTextWithMentions(note.title)}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <AuthorTag author={note.author} />
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Delete note`}
                    onClick={() => void handleDelete(note)}
                  >
                    <Trash2Icon />
                  </Button>
                </div>
              </div>
              {note.body ? (
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                  {renderTextWithMentions(note.body)}
                </p>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function WorkstreamWorkspaceView({ workstreamId }: { readonly workstreamId: string }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const dockyardContext = useDockyardContext();
  const threadAccessById = useThreadAccessMap();

  const { detail, loading, error, reload } = useWorkstreamDetail(workstreamId);
  const viewers = useWorkstreamViewers(workstreamId);

  const [activeTab, setActiveTab] = useState<ArtifactTab>("tasks");
  const [newTrackOpen, setNewTrackOpen] = useState(false);
  const [trackTitle, setTrackTitle] = useState("");
  const [trackRole, setTrackRole] = useState<WorkstreamTrackRole>("worker");
  const [trackBranch, setTrackBranch] = useState("");
  const [trackPrompt, setTrackPrompt] = useState("");
  const [creatingTrack, setCreatingTrack] = useState(false);
  const [launchingCoordinator, setLaunchingCoordinator] = useState(false);
  const [launchingTaskId, setLaunchingTaskId] = useState<string | null>(null);
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null);
  const presenceSourceId = useId();
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletingWorkstream, setDeletingWorkstream] = useState(false);
  const canWriteThreads = dockyardContext
    ? hasDockyardOrgPermission(dockyardContext.activeOrg, "threads:write")
    : false;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports active workstream presence on a reference-counted stack while mounted
  useEffect(() => {
    pushActivePresence(presenceSourceId, { workstreamId, threadId: null, priority: 1 });
    return () => {
      popActivePresence(presenceSourceId);
    };
  }, [presenceSourceId, workstreamId]);

  const workstream = detail?.workstream ?? null;
  const project = workstream?.projectId
    ? (projects.find((entry) => entry.id === workstream.projectId) ?? null)
    : null;
  const targetEnvironmentId: EnvironmentId | null =
    project?.environmentId ?? primaryEnvironmentId ?? connectedEnvironmentIds[0] ?? null;

  const openThread = (threadId: string) => {
    if (!targetEnvironmentId) {
      toastManager.add({
        type: "error",
        title: gt`No connected environment available`,
      });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: targetEnvironmentId,
        threadId: threadId as ThreadId,
      },
    });
  };

  const handleStatusChange = async (nextStatus: WorkstreamStatus) => {
    if (!workstream) return;
    const result = await updateWorkstream(workstream.id, { status: nextStatus });
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update status`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamRecord(result.data.workstream);
  };

  const handleTeamChange = async (nextTeamId: string | null) => {
    if (!workstream) return;
    const result = await updateWorkstream(workstream.id, { teamId: nextTeamId });
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update team`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamRecord(result.data.workstream);
    toastManager.add({
      type: "success",
      title: nextTeamId ? gt`Updated workstream team` : gt`Workstream set to Org-wide`,
    });
  };

  const handleCreateTrack = async (openAfter: boolean) => {
    if (!workstream || creatingTrack) return;
    setCreatingTrack(true);
    const trimmedTitle = trackTitle.trim();
    const trimmedPrompt = trackPrompt.trim();
    const result = await createWorkstreamTrack(workstream.id, {
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      role: trackRole,
      projectId: workstream.projectId,
      branch: trackBranch.trim() || workstream.defaultBranch,
      ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
    });
    setCreatingTrack(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not start thread`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamTracksUpdated(workstream.id, result.data.tracks, result.data.workstream);
    setNewTrackOpen(false);
    setTrackTitle("");
    setTrackBranch("");
    setTrackPrompt("");
    setTrackRole("worker");
    toastManager.add({
      type: "success",
      title: gt`Started your thread in this workstream`,
    });
    if (openAfter) {
      openThread(result.data.threadId);
    }
  };

  const handleStartCoordinator = async () => {
    if (!workstream || launchingCoordinator) return;
    setLaunchingCoordinator(true);
    const coordinatorPrompt = [
      `You are helping coordinate workstream "${workstream.title}".`,
      workstream.goal ? `Goal: ${workstream.goal}` : "",
      "Use the native workstream_* tools to review the shared Brief, refine Plan tasks and Validation checks, and help the team break down work.",
    ]
      .filter(Boolean)
      .join("\n\n");
    const result = await createWorkstreamTrack(workstream.id, {
      title: gt`${{ title: workstream.title }} · Coordinator`,
      role: "orchestrator",
      projectId: workstream.projectId,
      branch: workstream.defaultBranch,
      prompt: coordinatorPrompt,
    });
    setLaunchingCoordinator(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not start coordinator`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamTracksUpdated(workstream.id, result.data.tracks, result.data.workstream);
    toastManager.add({
      type: "success",
      title: gt`Coordinator thread started`,
    });
    openThread(result.data.threadId);
  };

  const handleForkTrack = async (track: WorkstreamTrackSummary) => {
    if (forkingThreadId !== null) return;
    setForkingThreadId(track.threadId);
    const result = await forkDockyardThread(track.threadId, { preserveWorkstream: true });
    setForkingThreadId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not fork thread`,
        description: result.error,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Forked thread into this workstream`,
    });
    openThread(result.data.threadId);
  };

  const handleLaunchTaskTrack = async (task: WorkstreamItemRecord) => {
    if (!workstream || launchingTaskId) return;
    setLaunchingTaskId(task.id);
    const taskPrompt = [
      `Workstream: ${workstream.title}`,
      `Task: ${task.title}`,
      task.body ? `Details:\n${task.body}` : "",
      "Use workstream_* tools to keep task status, validation checks, and notes up to date.",
    ]
      .filter(Boolean)
      .join("\n\n");
    const result = await createWorkstreamTrack(workstream.id, {
      title: task.title,
      role: "worker",
      taskId: task.id,
      projectId: workstream.projectId,
      branch: workstream.defaultBranch,
      prompt: taskPrompt,
    });
    setLaunchingTaskId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not start thread for task`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamTracksUpdated(workstream.id, result.data.tracks, result.data.workstream);
    applyWorkstreamItemUpsert(workstream.id, {
      ...task,
      threadId: result.data.threadId,
      status: task.status === "todo" ? "in_progress" : task.status,
    });
    openThread(result.data.threadId);
  };

  const handleUnlinkTrack = async (track: WorkstreamTrackSummary) => {
    const result = await unlinkWorkstreamTrack(track.workstreamId, track.threadId);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not unlink thread`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamTracksUpdated(track.workstreamId, result.data.tracks, result.data.workstream);
  };

  const handleDeleteWorkstream = async () => {
    if (!workstream || deletingWorkstream) return;
    setDeletingWorkstream(true);
    const result = await deleteWorkstream(workstream.id);
    setDeletingWorkstream(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete workstream`,
        description: result.error,
      });
      return;
    }
    applyWorkstreamDeleted(workstream.id);
    setDeleteDialogOpen(false);
    void navigate({ to: "/" });
  };

  const items = detail?.items ?? [];
  const tracks = detail?.tracks ?? [];
  const tasks = items.filter((item) => item.kind === "task");
  const checks = items.filter((item) => item.kind === "check");
  const notes = items.filter((item) => item.kind === "note");
  const needsHumanCount = tracks.filter((track) => {
    if (!track.needsHuman) return false;
    const role = threadAccessById[track.threadId]?.myRole ?? track.myRole;
    return role === undefined || role === "owner" || role === "collaborate";
  }).length;
  const doneTaskCount = tasks.filter((task) => task.status === "done").length;
  const passingCheckCount = checks.filter((check) => check.status === "passing").length;

  const orgTeams = [...(dockyardContext?.teams ?? [])].toSorted((a, b) => {
    if (a.isMember !== b.isMember) return a.isMember ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const currentTeam = workstream?.teamId
    ? (orgTeams.find((team) => team.teamId === workstream.teamId) ?? null)
    : null;
  const currentTeamSlug = currentTeam?.slug ?? workstream?.teamSlug ?? null;
  const currentTeamLabel = currentTeamSlug ? `@${currentTeamSlug}` : gt`Org-wide`;

  const currentStatusLabel = workstream
    ? m(
        STATUS_OPTIONS.find((option) => option.value === workstream.status)?.label ??
          STATUS_OPTIONS[0]!.label,
      )
    : "";
  const selectedRoleLabel = m(
    ROLE_OPTIONS.find((option) => option.value === trackRole)?.label ?? ROLE_OPTIONS[0]!.label,
  );

  return (
    <SidebarInset
      {...workspaceAreaProps("workstream", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="justify-between border-b">
          <div className="flex min-w-0 items-center gap-2">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Back to workspace`}
              onClick={() => void navigate({ to: "/" })}
            >
              <ArrowLeftIcon />
            </Button>
            <LayersIcon className="size-4 shrink-0 text-muted-foreground" />
            <h1 className="truncate text-sm font-semibold text-foreground">
              {workstream ? workstream.title : gt`Workstream`}
            </h1>
            {workstream ? (
              <div className="min-w-28 shrink-0">
                <Select
                  value={workstream.status}
                  onValueChange={(value) => {
                    if (typeof value === "string") {
                      void handleStatusChange(value as WorkstreamStatus);
                    }
                  }}
                >
                  <SelectTrigger size="xs">
                    <SelectValue>{currentStatusLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {STATUS_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {m(option.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            {workstream ? (
              orgTeams.length > 0 ? (
                <div className="min-w-28 shrink-0">
                  <Select
                    value={workstream.teamId ?? ORG_WIDE_TEAM_VALUE}
                    onValueChange={(value) => {
                      if (typeof value === "string") {
                        void handleTeamChange(value === ORG_WIDE_TEAM_VALUE ? null : value);
                      }
                    }}
                  >
                    <SelectTrigger size="xs" aria-label={gt`Workstream team`}>
                      <SelectValue>{currentTeamLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value={ORG_WIDE_TEAM_VALUE}>{gt`Org-wide`}</SelectItem>
                      {orgTeams.map((team) => (
                        <SelectItem key={team.teamId} value={team.teamId}>
                          @{team.slug}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : (
                <Badge variant="outline" size="sm">
                  <UsersIcon />
                  <span>{currentTeamLabel}</span>
                </Badge>
              )
            ) : null}
            {project ? (
              <Badge variant="outline" size="sm">
                <FolderGit2Icon />
                <span className="max-w-32 truncate">{project.title}</span>
              </Badge>
            ) : null}
            {workstream?.defaultBranch ? (
              <Badge variant="outline" size="sm">
                <GitBranchIcon />
                <span className="max-w-28 truncate font-mono">{workstream.defaultBranch}</span>
              </Badge>
            ) : null}
            {needsHumanCount > 0 ? (
              <Badge variant="warning" size="sm">
                <AlertTriangleIcon />
                <T>
                  <Var>{needsHumanCount}</Var> Needs Human
                </T>
              </Badge>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <WorkstreamPeerAvatarStack peers={viewers} size="sm" />
            <Button
              size="xs"
              variant="outline"
              disabled={!workstream || launchingCoordinator}
              onClick={() => void handleStartCoordinator()}
            >
              {launchingCoordinator ? <Spinner size="xs" /> : <BotIcon />}
              <T>Start coordinator</T>
            </Button>
            <Button
              size="xs"
              disabled={!workstream}
              onClick={() => {
                setTrackBranch(workstream?.defaultBranch ?? "");
                setNewTrackOpen(true);
              }}
            >
              <PlusIcon />
              <T>Start my thread</T>
            </Button>
            {workstream ? (
              <Button
                size="icon-xs"
                variant="ghost-destructive"
                aria-label={gt`Delete workstream`}
                onClick={() => setDeleteDialogOpen(true)}
              >
                <Trash2Icon />
              </Button>
            ) : null}
          </div>
        </WorkspacePageHeader>

        {loading && !detail ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner size="sm" tone="muted" />
            <T>Loading workstream…</T>
          </div>
        ) : error && !detail ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-destructive-foreground">{error}</p>
            <Button size="sm" variant="outline" onClick={reload}>
              <RefreshCwIcon />
              <T>Retry</T>
            </Button>
          </div>
        ) : workstream ? (
          <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border overflow-hidden lg:grid-cols-12 lg:divide-x lg:divide-y-0">
            {/* Left Pane — Team Threads */}
            <section
              aria-label={gt`Team Threads`}
              className="flex min-h-0 flex-col overflow-hidden lg:col-span-5"
            >
              <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <T>Team Threads</T>
                  </span>
                  <Badge variant="secondary" size="sm">
                    {tracks.length}
                  </Badge>
                </div>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Refresh`}
                  onClick={reload}
                >
                  <RefreshCwIcon />
                </Button>
              </div>

              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
                {tracks.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border p-8 text-center">
                    <UsersIcon className="size-6 text-muted-foreground" />
                    <div className="space-y-1">
                      <p className="text-sm font-medium text-foreground">
                        <T>No team threads yet</T>
                      </p>
                      <p className="text-xs text-muted-foreground">
                        <T>
                          Start your own thread in this workstream, or attach an existing thread
                          from its header. Teammates see your thread read-only by default.
                        </T>
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button
                        size="xs"
                        onClick={() => {
                          setTrackBranch(workstream.defaultBranch ?? "");
                          setNewTrackOpen(true);
                        }}
                      >
                        <PlusIcon />
                        <T>Start my thread</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={launchingCoordinator}
                        onClick={() => void handleStartCoordinator()}
                      >
                        {launchingCoordinator ? <Spinner size="xs" /> : <BotIcon />}
                        <T>Start coordinator</T>
                      </Button>
                    </div>
                  </div>
                ) : (
                  tracks.map((track) => (
                    <TrackCard
                      key={track.threadId}
                      track={track}
                      canWriteThreads={canWriteThreads}
                      forkingThreadId={forkingThreadId}
                      onOpenTrack={openThread}
                      onForkTrack={(target) => void handleForkTrack(target)}
                      onUnlinkTrack={(target) => void handleUnlinkTrack(target)}
                    />
                  ))
                )}
              </div>
            </section>

            {/* Right Pane — Shared Living Artifacts */}
            <section
              aria-label={gt`Shared Living Artifacts`}
              className="flex min-h-0 flex-col overflow-hidden lg:col-span-7"
            >
              <div
                role="tablist"
                aria-label={gt`Workstream artifacts`}
                className="flex items-center gap-1 border-b border-border px-4 py-2"
              >
                <Button
                  role="tab"
                  aria-selected={activeTab === "brief"}
                  size="xs"
                  variant={activeTab === "brief" ? "secondary" : "ghost-muted"}
                  onClick={() => setActiveTab("brief")}
                >
                  <FileTextIcon />
                  <T>Brief</T>
                </Button>
                <Button
                  role="tab"
                  aria-selected={activeTab === "tasks"}
                  size="xs"
                  variant={activeTab === "tasks" ? "secondary" : "ghost-muted"}
                  onClick={() => setActiveTab("tasks")}
                >
                  <ListChecksIcon />
                  <T>Plan &amp; Tasks</T>
                  <Badge variant="outline" size="sm">
                    {doneTaskCount}/{tasks.length}
                  </Badge>
                </Button>
                <Button
                  role="tab"
                  aria-selected={activeTab === "checks"}
                  size="xs"
                  variant={activeTab === "checks" ? "secondary" : "ghost-muted"}
                  onClick={() => setActiveTab("checks")}
                >
                  <ShieldCheckIcon />
                  <T>Validation</T>
                  <Badge variant="outline" size="sm">
                    {passingCheckCount}/{checks.length}
                  </Badge>
                </Button>
                <Button
                  role="tab"
                  aria-selected={activeTab === "notes"}
                  size="xs"
                  variant={activeTab === "notes" ? "secondary" : "ghost-muted"}
                  onClick={() => setActiveTab("notes")}
                >
                  <MessageSquareTextIcon />
                  <T>Notes &amp; Decisions</T>
                  {notes.length > 0 ? (
                    <Badge variant="outline" size="sm">
                      {notes.length}
                    </Badge>
                  ) : null}
                </Button>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                {activeTab === "brief" ? (
                  <BriefEditorPane key={workstream.id} workstream={workstream} />
                ) : null}
                {activeTab === "tasks" ? (
                  <TasksPane
                    key={workstream.id}
                    workstream={workstream}
                    tasks={tasks}
                    onOpenTrack={openThread}
                    onLaunchTaskTrack={(task) => void handleLaunchTaskTrack(task)}
                    launchingTaskId={launchingTaskId}
                  />
                ) : null}
                {activeTab === "checks" ? (
                  <ChecksPane key={workstream.id} workstream={workstream} checks={checks} />
                ) : null}
                {activeTab === "notes" ? (
                  <NotesPane key={workstream.id} workstream={workstream} notes={notes} />
                ) : null}
              </div>
            </section>
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-muted-foreground">
              <T>This workstream is no longer available.</T>
            </p>
            <Button size="sm" variant="outline" onClick={() => void navigate({ to: "/" })}>
              <ArrowLeftIcon />
              <T>Back to workspace</T>
            </Button>
          </div>
        )}
      </div>

      <Dialog open={newTrackOpen} onOpenChange={setNewTrackOpen}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>Start my thread</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Start a thread owned by you in this workstream. Teammates see it read-only by
                default.
              </T>
            </DialogDescription>
          </DialogHeader>

          <DialogPanel>
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="new-track-title"
                  className="block text-xs font-medium text-muted-foreground"
                >
                  <T>Thread Title</T>
                </label>
                <Input
                  id="new-track-title"
                  size="sm"
                  value={trackTitle}
                  onChange={(event) => setTrackTitle(event.target.value)}
                  placeholder={gt`e.g. Implement OAuth callback handler`}
                  autoFocus
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">
                    <T>Focus</T>
                  </div>
                  <Select
                    value={trackRole}
                    onValueChange={(value) => {
                      if (typeof value === "string") setTrackRole(value as WorkstreamTrackRole);
                    }}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue>{selectedRoleLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {ROLE_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {m(option.label)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="new-track-branch"
                    className="block text-xs font-medium text-muted-foreground"
                  >
                    <T>Branch</T>
                  </label>
                  <Input
                    id="new-track-branch"
                    size="sm"
                    font="mono"
                    value={trackBranch}
                    onChange={(event) => setTrackBranch(event.target.value)}
                    placeholder={workstream?.defaultBranch ?? "main"}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="new-track-prompt"
                  className="block text-xs font-medium text-muted-foreground"
                >
                  <T>Initial Prompt</T>
                </label>
                <Textarea
                  id="new-track-prompt"
                  size="sm"
                  rows={4}
                  value={trackPrompt}
                  onChange={(event) => setTrackPrompt(event.target.value)}
                  placeholder={gt`Instructions for your thread…`}
                />
              </div>
            </div>
          </DialogPanel>

          <DialogFooter>
            <Button
              size="sm"
              variant="outline"
              disabled={creatingTrack}
              onClick={() => void handleCreateTrack(false)}
            >
              {creatingTrack ? <Spinner size="xs" /> : null}
              <T>Start in workstream</T>
            </Button>
            <Button size="sm" disabled={creatingTrack} onClick={() => void handleCreateTrack(true)}>
              {creatingTrack ? <Spinner size="xs" /> : null}
              <T>Start &amp; Open</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Delete Workstream</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Remove this workstream and its shared plan, validation checks, and notes. Linked
                agent threads stay accessible in your workspace.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              size="sm"
              variant="outline"
              disabled={deletingWorkstream}
              onClick={() => setDeleteDialogOpen(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={deletingWorkstream}
              onClick={() => void handleDeleteWorkstream()}
            >
              {deletingWorkstream ? <Spinner size="xs" /> : null}
              <T>Delete Workstream</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SidebarInset>
  );
}
