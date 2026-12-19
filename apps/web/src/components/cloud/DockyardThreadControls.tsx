import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  EyeIcon,
  GitForkIcon,
  LaptopIcon,
  LockIcon,
  PlusIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import {
  forkDockyardThread,
  isDockyardCloudMode,
  listDockyardOrgMembers,
  type DockyardOrgMember,
} from "~/lib/dockyardApi";
import {
  updateThreadAccess,
  type ThreadAccessMode,
  type ThreadAccessSummary,
} from "~/lib/workstreamsApi";
import { ReadOnlyComposerBar, ReadOnlyComposerLead } from "../chat/ReadOnlyComposerBar";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { DockyardForkLocallyDialog } from "./DockyardForkLocallyDialog";
import {
  DockyardMemberAvatar,
  formatDockyardMemberLabel,
  formatDockyardShortUserId,
} from "./DockyardMemberAvatar";
import { useDockyardContext } from "./DockyardOrgSwitcher";
import { DockyardThreadHeaderWorkstreamExtras } from "./workstreams/DockyardThreadPresence";
import { applyThreadAccessUpdated, useThreadAccess } from "./workstreams/workstreamsLiveStore";

function isEligibleCollaborator(
  member: DockyardOrgMember,
  selfUserId: string,
  existingIds: ReadonlySet<string>,
): member is DockyardOrgMember & { readonly user_sub: string } {
  if (!member.user_sub) return false;
  if (member.user_sub === selfUserId) return false;
  if (member.status !== "active") return false;
  if (existingIds.has(member.user_sub)) return false;
  const allRoles = [member.role.slug, ...member.roles.map((role) => role.slug)].map((slug) =>
    slug.toLowerCase(),
  );
  const isAdmin = allRoles.includes("admin") || member.permissions.includes("org:manage");
  if (isAdmin) return true;
  if (member.permissions.length > 0) {
    return member.permissions.includes("threads:write");
  }
  return !allRoles.every(
    (slug) => slug === "viewer" || slug === "readonly" || slug === "read_only",
  );
}

function OwnerAccessPopover({
  threadId,
  access,
  selfUserId,
  contextMembers,
}: {
  readonly threadId: ThreadId;
  readonly access: ThreadAccessSummary;
  readonly selfUserId: string;
  readonly contextMembers: ReadonlyArray<DockyardOrgMember> | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadedMembers, setLoadedMembers] = useState<ReadonlyArray<DockyardOrgMember> | null>(null);
  const [loadingMembers, setLoadingMembers] = useState(false);

  const members = contextMembers ?? loadedMembers ?? [];
  const memberBySub = new Map<string, DockyardOrgMember>();
  for (const member of members) {
    if (member.user_sub) {
      memberBySub.set(member.user_sub, member);
    }
  }

  const collaboratorSet = new Set(access.collaboratorUserIds);
  const addableMembers = members.filter((member) =>
    isEligibleCollaborator(member, selfUserId, collaboratorSet),
  );

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen && contextMembers === undefined && loadedMembers === null && !loadingMembers) {
      setLoadingMembers(true);
      void listDockyardOrgMembers().then((result) => {
        setLoadingMembers(false);
        if (result.ok) {
          setLoadedMembers(result.data.members);
        }
      });
    }
  };

  const handleSetAccessMode = async (nextMode: ThreadAccessMode) => {
    if (saving || access.accessMode === nextMode) return;
    setSaving(true);
    const result = await updateThreadAccess(threadId, { accessMode: nextMode });
    setSaving(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update thread access`,
        description: result.error,
      });
      return;
    }
    applyThreadAccessUpdated(result.data.access);
    toastManager.add({
      type: "success",
      title:
        nextMode === "private"
          ? gt`Thread set to Private`
          : nextMode === "org_collaborate"
            ? gt`Thread open for org collaboration`
            : gt`Thread set to Org: View only`,
    });
  };

  const handleAddCollaborator = async (userId: string, label: string) => {
    if (saving) return;
    const nextCollaborators = [...access.collaboratorUserIds, userId];
    setSaving(true);
    const result = await updateThreadAccess(threadId, {
      collaboratorUserIds: nextCollaborators,
    });
    setSaving(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not add collaborator`,
        description: result.error,
      });
      return;
    }
    applyThreadAccessUpdated(result.data.access);
    toastManager.add({
      type: "success",
      title: gt`Added ${{ name: label }} as collaborator`,
    });
  };

  const handleRemoveCollaborator = async (userId: string, label: string) => {
    if (saving) return;
    const nextCollaborators = access.collaboratorUserIds.filter((entry) => entry !== userId);
    setSaving(true);
    const result = await updateThreadAccess(threadId, {
      collaboratorUserIds: nextCollaborators,
    });
    setSaving(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not remove collaborator`,
        description: result.error,
      });
      return;
    }
    applyThreadAccessUpdated(result.data.access);
    toastManager.add({
      type: "success",
      title: gt`Removed ${{ name: label }} from collaborators`,
    });
  };

  const collaboratorCount = access.collaboratorUserIds.length;
  const triggerIcon =
    access.accessMode === "private" ? (
      <LockIcon />
    ) : access.accessMode === "org_collaborate" || collaboratorCount > 0 ? (
      <UsersIcon />
    ) : (
      <EyeIcon />
    );
  const triggerLabel =
    access.accessMode === "private"
      ? gt`Private`
      : access.accessMode === "org_collaborate"
        ? gt`Org: Collaborate`
        : collaboratorCount > 0
          ? gt`${plural(
              { count: collaboratorCount },
              {
                one: part`${{ count: collaboratorCount }} collaborator`,
                other: part`${{ count: collaboratorCount }} collaborators`,
              },
            )}`
          : gt`Org: View only`;

  const visibilityOptions: ReadonlyArray<{
    readonly mode: ThreadAccessMode;
    readonly icon: typeof LockIcon;
    readonly title: string;
    readonly description: string;
  }> = [
    {
      mode: "private",
      icon: LockIcon,
      title: gt`Private`,
      description: gt`Only you can see and prompt this thread`,
    },
    {
      mode: "org_view",
      icon: EyeIcon,
      title: gt`Org: View only`,
      description: gt`Default: teammates can watch and fork`,
    },
    {
      mode: "org_collaborate",
      icon: UsersIcon,
      title: gt`Org: Collaborate`,
      description: gt`Any org writer can prompt this thread`,
    },
  ];

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="outline"
            disabled={saving}
            aria-label={gt`Thread access: ${{ state: triggerLabel }}`}
          />
        }
      >
        {saving ? <Spinner size="xs" /> : triggerIcon}
        <span>{triggerLabel}</span>
      </PopoverTrigger>
      <PopoverPopup width="md" padding="compact" align="end">
        <div className="space-y-3">
          <div className="space-y-1">
            <div className="px-1.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
              <T>Workspace visibility</T>
            </div>
            <div className="space-y-0.5">
              {visibilityOptions.map((option) => {
                const OptionIcon = option.icon;
                const active = access.accessMode === option.mode;
                return (
                  <button
                    key={option.mode}
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSetAccessMode(option.mode)}
                    className={
                      active
                        ? "flex w-full cursor-pointer items-start gap-2 rounded-md bg-accent px-2 py-1.5 text-left text-accent-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        : "flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    }
                  >
                    <OptionIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-medium">{option.title}</span>
                      <span className="block text-2xs text-muted-foreground">
                        {option.description}
                      </span>
                    </span>
                    {active ? (
                      <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          {access.accessMode !== "private" ? (
            <div className="space-y-2 border-t border-border pt-2.5">
              <div className="px-1.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                <T>Collaborators</T>
              </div>

              {access.collaboratorUserIds.length > 0 ? (
                <ul className="space-y-1">
                  {access.collaboratorUserIds.map((userId) => {
                    const member = memberBySub.get(userId);
                    const label = member
                      ? formatDockyardMemberLabel({
                          displayName: member.displayName,
                          githubLogin: member.githubLogin,
                          userId,
                        })
                      : formatDockyardShortUserId(userId);
                    return (
                      <li
                        key={userId}
                        className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <DockyardMemberAvatar
                            displayName={label}
                            avatarUrl={member?.avatarUrl}
                            size="xs"
                          />
                          <span className="truncate text-xs text-foreground">{label}</span>
                        </div>
                        <Button
                          size="icon-micro"
                          variant="ghost-muted"
                          disabled={saving}
                          aria-label={gt`Remove ${{ name: label }} from collaborators`}
                          onClick={() => void handleRemoveCollaborator(userId, label)}
                        >
                          <XIcon />
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {loadingMembers ? (
                <div className="flex items-center gap-1.5 px-1.5 py-1 text-xs text-muted-foreground">
                  <Spinner size="xs" tone="muted" />
                  <T>Loading teammates…</T>
                </div>
              ) : addableMembers.length > 0 ? (
                <div className="max-h-36 space-y-0.5 overflow-y-auto">
                  {addableMembers.map((member) => {
                    const label = formatDockyardMemberLabel({
                      displayName: member.displayName,
                      githubLogin: member.githubLogin,
                      userId: member.user_sub,
                    });
                    return (
                      <button
                        key={member.user_sub}
                        type="button"
                        disabled={saving}
                        onClick={() => void handleAddCollaborator(member.user_sub, label)}
                        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <DockyardMemberAvatar
                            displayName={label}
                            avatarUrl={member.avatarUrl}
                            size="xs"
                          />
                          <span className="truncate">{label}</span>
                        </span>
                        <PlusIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      </button>
                    );
                  })}
                </div>
              ) : access.collaboratorUserIds.length === 0 ? (
                <p className="px-1.5 text-2xs text-muted-foreground">
                  <T>No other active teammates available to add.</T>
                </p>
              ) : null}

              <p className="px-1.5 text-2xs leading-relaxed text-muted-foreground">
                <T>
                  Collaborators can prompt this thread; their messages are marked to the agent as
                  not the owner.
                </T>
              </p>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function DockyardThreadControlsInner({
  environmentId,
  threadId,
  projectId = null,
  branch = null,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId?: string | null | undefined;
  readonly branch?: string | null | undefined;
}) {
  const context = useDockyardContext();
  const access = useThreadAccess(threadId);
  const gt = useGT();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [forkLocallyOpen, setForkLocallyOpen] = useState(false);

  if (!context) return null;

  const handleForkInDockyard = async () => {
    if (busy) return;
    setBusy(true);
    const progressToast = toastManager.add({
      type: "loading",
      title: gt`Forking thread...`,
      description: gt`Creating your own copy of this thread`,
      timeout: 0,
    });
    const result = await forkDockyardThread(threadId, { preserveWorkstream: true });
    toastManager.close(progressToast);
    setBusy(false);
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
      title: gt`Forked thread into your workspace`,
    });
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: result.data.threadId as ThreadId },
    });
  };

  return (
    <div className="flex shrink-0 items-center gap-1.5" data-dockyard-thread-controls="true">
      <DockyardThreadHeaderWorkstreamExtras
        environmentId={environmentId}
        threadId={threadId}
        projectId={projectId}
        branch={branch}
      />

      {access?.myRole === "owner" ? (
        <OwnerAccessPopover
          threadId={threadId}
          access={access}
          selfUserId={context.user.userId}
          contextMembers={context.members}
        />
      ) : access?.myRole === "view" ? (
        <Badge variant="outline" size="sm">
          <EyeIcon />
          {access.ownerDisplayName ? (
            <T>
              View only · <Var>{access.ownerDisplayName}</Var>
            </T>
          ) : (
            <T>View only</T>
          )}
        </Badge>
      ) : access?.myRole === "collaborate" ? (
        <Badge variant="info" size="sm">
          <UsersIcon />
          {access.ownerDisplayName ? (
            <T>
              Collaborator · <Var>{access.ownerDisplayName}</Var>
            </T>
          ) : (
            <T>Collaborator</T>
          )}
        </Badge>
      ) : access?.myRole === "none" ? (
        <Badge variant="outline" size="sm">
          <LockIcon />
          <T>Private</T>
        </Badge>
      ) : null}

      {access?.myRole !== "none" ? (
        <Menu>
          <MenuTrigger
            render={
              <Button size="xs" variant="outline" disabled={busy} aria-label={gt`Fork thread`} />
            }
          >
            {busy ? <Spinner size="xs" /> : <GitForkIcon />}
            {busy ? <T>Forking…</T> : <T>Fork</T>}
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem disabled={busy} onClick={() => void handleForkInDockyard()}>
              <GitForkIcon />
              <T>Fork in Dockyard</T>
            </MenuItem>
            <MenuItem onClick={() => setForkLocallyOpen(true)}>
              <LaptopIcon />
              <T>Fork locally</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}

      <DockyardForkLocallyDialog
        open={forkLocallyOpen}
        onOpenChange={setForkLocallyOpen}
        sourceEnvironmentId={environmentId}
        threadId={threadId}
      />
    </div>
  );
}

export function DockyardThreadControls(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId?: string | null | undefined;
  readonly branch?: string | null | undefined;
}) {
  if (!isDockyardCloudMode()) return null;
  return <DockyardThreadControlsInner {...props} />;
}

export function DockyardReadOnlyThreadBar({
  environmentId,
  threadId,
  access,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly access: ThreadAccessSummary;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [forking, setForking] = useState(false);
  const [forkLocallyOpen, setForkLocallyOpen] = useState(false);

  const isPrivate = access.myRole === "none";

  const handleForkInDockyard = async () => {
    if (forking) return;
    setForking(true);
    const progressToast = toastManager.add({
      type: "loading",
      title: gt`Forking thread...`,
      description: gt`Creating your own copy of this thread`,
      timeout: 0,
    });
    const result = await forkDockyardThread(threadId, { preserveWorkstream: true });
    toastManager.close(progressToast);
    setForking(false);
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
      title: gt`Forked thread into your workspace`,
    });
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: result.data.threadId as ThreadId },
    });
  };

  return (
    <>
      <ReadOnlyComposerBar
        actions={
          isPrivate ? undefined : (
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                disabled={forking}
                onClick={() => void handleForkInDockyard()}
              >
                {forking ? <Spinner size="xs" /> : <GitForkIcon />}
                <T>Fork in Dockyard</T>
              </Button>
              <Button size="xs" variant="secondary" onClick={() => setForkLocallyOpen(true)}>
                <LaptopIcon />
                <T>Fork locally</T>
              </Button>
            </div>
          )
        }
      >
        <ReadOnlyComposerLead>
          {isPrivate ? (
            <LockIcon className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <EyeIcon className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 truncate font-medium text-foreground">
            {isPrivate ? (
              <T>This thread is private</T>
            ) : access.ownerDisplayName ? (
              <T>
                Read-only · Owned by <Var>{access.ownerDisplayName}</Var>
              </T>
            ) : (
              <T>Read-only thread</T>
            )}
          </span>
        </ReadOnlyComposerLead>
      </ReadOnlyComposerBar>

      <DockyardForkLocallyDialog
        open={forkLocallyOpen}
        onOpenChange={setForkLocallyOpen}
        sourceEnvironmentId={environmentId}
        threadId={threadId}
      />
    </>
  );
}
