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
import { useEffect, useRef, useState } from "react";
import {
  forkDockyardThread,
  hasDockyardOrgPermission,
  refreshDockyardContextNow,
  type DockyardOrgMember,
} from "~/lib/dockyardApi";
import {
  updateThreadAccess,
  type ThreadAccessMode,
  type ThreadAccessSummary,
} from "~/lib/workstreamsApi";
import { usePrimaryEnvironmentId } from "~/state/environments";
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
import {
  applyThreadAccessUpdated,
  isDockyardPrimaryEnvironment,
  useThreadAccess,
} from "./workstreams/workstreamsLiveStore";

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

function useDockyardForkAction(environmentId: EnvironmentId, threadId: ThreadId) {
  const gt = useGT();
  const navigate = useNavigate();
  const [forking, setForking] = useState(false);
  const activeThreadIdRef = useRef<ThreadId | null>(threadId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mounted threadId so post-await fork navigation skips unmounted or switched threads
  useEffect(() => {
    activeThreadIdRef.current = threadId;
    return () => {
      activeThreadIdRef.current = null;
    };
  }, [threadId]);

  const forkInDockyard = async () => {
    if (forking) return;
    const startedThreadId = threadId;
    setForking(true);
    const progressToast = toastManager.add({
      type: "loading",
      title: gt`Forking thread...`,
      description: gt`Creating your own copy of this thread`,
      timeout: 0,
    });
    const result = await forkDockyardThread(startedThreadId, { preserveWorkstream: true });
    toastManager.close(progressToast);
    if (activeThreadIdRef.current === startedThreadId) {
      setForking(false);
    }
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
    if (activeThreadIdRef.current !== startedThreadId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: result.data.threadId as ThreadId },
    });
  };

  return { forking, forkInDockyard };
}

function renderRoleBadge(access: ThreadAccessSummary) {
  if (access.myRole === "view") {
    return (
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
    );
  }
  if (access.myRole === "collaborate") {
    return (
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
    );
  }
  if (access.myRole === "none") {
    return (
      <Badge variant="outline" size="sm">
        <LockIcon />
        <T>Private</T>
      </Badge>
    );
  }
  return null;
}

function OwnerAccessPopover({
  threadId,
  access,
  selfUserId,
  members,
}: {
  readonly threadId: ThreadId;
  readonly access: ThreadAccessSummary;
  readonly selfUserId: string;
  readonly members: ReadonlyArray<DockyardOrgMember>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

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
    if (nextOpen && members.length === 0) {
      void refreshDockyardContextNow();
    }
  };

  const saveAccess = async (
    patch: {
      readonly accessMode?: ThreadAccessMode;
      readonly collaboratorUserIds?: ReadonlyArray<string>;
    },
    messages: { readonly errorTitle: string; readonly successTitle: string },
  ) => {
    if (saving) return;
    setSaving(true);
    const result = await updateThreadAccess(threadId, patch);
    setSaving(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: messages.errorTitle,
        description: result.error,
      });
      return;
    }
    applyThreadAccessUpdated(result.data.access);
    toastManager.add({
      type: "success",
      title: messages.successTitle,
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
    readonly successTitle: string;
  }> = [
    {
      mode: "private",
      icon: LockIcon,
      title: gt`Private`,
      description: gt`Only you can see and prompt this thread`,
      successTitle: gt`Thread set to Private`,
    },
    {
      mode: "org_view",
      icon: EyeIcon,
      title: gt`Org: View only`,
      description: gt`Default: teammates can watch and fork`,
      successTitle: gt`Thread set to Org: View only`,
    },
    {
      mode: "org_collaborate",
      icon: UsersIcon,
      title: gt`Org: Collaborate`,
      description: gt`Any org writer can prompt this thread`,
      successTitle: gt`Thread open for org collaboration`,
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
                    onClick={() => {
                      if (active) return;
                      void saveAccess(
                        { accessMode: option.mode },
                        {
                          errorTitle: gt`Could not update thread access`,
                          successTitle: option.successTitle,
                        },
                      );
                    }}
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

          {access.accessMode === "org_collaborate" ? (
            <p className="border-t border-border px-1.5 pt-2.5 text-2xs leading-relaxed text-muted-foreground">
              <T>All organization members with write access can already collaborate.</T>
            </p>
          ) : access.accessMode === "org_view" ? (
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
                          onClick={() =>
                            void saveAccess(
                              {
                                collaboratorUserIds: access.collaboratorUserIds.filter(
                                  (entry) => entry !== userId,
                                ),
                              },
                              {
                                errorTitle: gt`Could not remove collaborator`,
                                successTitle: gt`Removed ${{ name: label }} from collaborators`,
                              },
                            )
                          }
                        >
                          <XIcon />
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {addableMembers.length > 0 ? (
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
                        onClick={() =>
                          void saveAccess(
                            {
                              collaboratorUserIds: [...access.collaboratorUserIds, member.user_sub],
                            },
                            {
                              errorTitle: gt`Could not add collaborator`,
                              successTitle: gt`Added ${{ name: label }} as collaborator`,
                            },
                          )
                        }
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
  const { forking, forkInDockyard } = useDockyardForkAction(environmentId, threadId);
  const [forkLocallyOpen, setForkLocallyOpen] = useState(false);

  if (!context) return null;

  const canForkInDockyard = hasDockyardOrgPermission(context.activeOrg, "threads:write");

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
          members={context.members ?? []}
        />
      ) : access ? (
        renderRoleBadge(access)
      ) : null}

      {access?.myRole !== "none" ? (
        <Menu>
          <MenuTrigger
            render={
              <Button size="xs" variant="outline" disabled={forking} aria-label={gt`Fork thread`} />
            }
          >
            {forking ? <Spinner size="xs" /> : <GitForkIcon />}
            {forking ? <T>Forking…</T> : <T>Fork</T>}
            <ChevronDownIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {canForkInDockyard ? (
              <MenuItem disabled={forking} onClick={() => void forkInDockyard()}>
                <GitForkIcon />
                <T>Fork in Dockyard</T>
              </MenuItem>
            ) : null}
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
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  if (!isDockyardPrimaryEnvironment(props.environmentId, primaryEnvironmentId)) return null;
  return <DockyardThreadControlsInner key={props.threadId} {...props} />;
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
  const context = useDockyardContext();
  const { forking, forkInDockyard } = useDockyardForkAction(environmentId, threadId);
  const [forkLocallyOpen, setForkLocallyOpen] = useState(false);

  const isPrivate = access.myRole === "none";
  const canForkInDockyard = context
    ? hasDockyardOrgPermission(context.activeOrg, "threads:write")
    : false;

  return (
    <>
      <ReadOnlyComposerBar
        actions={
          isPrivate ? undefined : (
            <div className="flex shrink-0 items-center gap-1.5">
              {canForkInDockyard ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={forking}
                  onClick={() => void forkInDockyard()}
                >
                  {forking ? <Spinner size="xs" /> : <GitForkIcon />}
                  <T>Fork in Dockyard</T>
                </Button>
              ) : null}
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
