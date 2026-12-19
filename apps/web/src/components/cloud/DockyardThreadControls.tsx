import { formatAuthorInitials } from "@t3tools/client-runtime/user-message";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  EyeIcon,
  GitForkIcon,
  Link2Icon,
  LockIcon,
  UserPlusIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import {
  forkDockyardThread,
  hasDockyardOrgPermission,
  updateDockyardThreadSharing,
  type DockyardOrgMember,
  type DockyardThreadGrant,
  type DockyardThreadGrantRole,
  type DockyardThreadOrgRole,
} from "~/lib/dockyardApi";
import { cn } from "~/lib/utils";
import { ReadOnlyComposerBar, ReadOnlyComposerLead } from "../chat/ReadOnlyComposerBar";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useDockyardContext } from "./DockyardOrgSwitcher";
import {
  applyDockyardThreadSharingUpdate,
  buildDockyardSharingPayload,
  formatDockyardOwnerLabel,
  useDockyardThreadSharing,
} from "./dockyardSharingStore";

function resolveMemberLabel(member: DockyardOrgMember | undefined, userId: string): string {
  const displayName = member?.displayName?.trim();
  if (displayName) return displayName;
  const login = member?.githubLogin?.trim();
  if (login) return `@${login}`;
  return userId.startsWith("usr_") ? `usr_${userId.slice(4, 14)}` : userId.slice(0, 14);
}

function MemberAvatar({
  displayName,
  avatarUrl,
}: {
  readonly displayName: string;
  readonly avatarUrl?: string | null | undefined;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = Boolean(avatarUrl) && failedSrc !== avatarUrl;
  if (showImage && avatarUrl) {
    return (
      <img
        src={avatarUrl}
        alt={displayName}
        onError={() => setFailedSrc(avatarUrl)}
        className="size-5 shrink-0 rounded-full object-cover"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-3xs font-semibold text-foreground"
    >
      {formatAuthorInitials(displayName)}
    </span>
  );
}

function useDockyardForkAction(environmentId: EnvironmentId, threadId: ThreadId) {
  const gt = useGT();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  const handleFork = async () => {
    if (busy) return;
    setBusy(true);
    const progressToast = toastManager.add({
      type: "loading",
      title: gt`Forking thread...`,
      description: gt`Creating an isolated copy of this thread`,
      timeout: 0,
    });
    const result = await forkDockyardThread(threadId);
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

  return { busy, handleFork };
}

export function DockyardReadOnlyThreadBar({
  environmentId,
  threadId,
  ownerLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly ownerLabel: string;
}) {
  const { busy, handleFork } = useDockyardForkAction(environmentId, threadId);

  return (
    <div data-dockyard-readonly-bar="true">
      <ReadOnlyComposerBar
        actions={
          <Button size="sm" variant="default" disabled={busy} onClick={() => void handleFork()}>
            {busy ? <Spinner size="xs" /> : <GitForkIcon />}
            {busy ? <T>Forking…</T> : <T>Fork into my workspace</T>}
          </Button>
        }
      >
        <ReadOnlyComposerLead>
          <EyeIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate text-sm text-foreground">
            <T>
              Viewing <Var>{ownerLabel}</Var>&apos;s live thread · Read-only
            </T>
          </span>
        </ReadOnlyComposerLead>
      </ReadOnlyComposerBar>
    </div>
  );
}

export function DockyardThreadControls({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const context = useDockyardContext();
  const sharing = useDockyardThreadSharing(context ? threadId : null);
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [addGrantRole, setAddGrantRole] = useState<DockyardThreadGrantRole>("view");
  const forkAction = useDockyardForkAction(environmentId, threadId);

  if (!context || !sharing) return null;

  const isOwner = sharing.myRole === "owner" || sharing.ownerUserId === context.user.userId;
  const canShareThread = hasDockyardOrgPermission(context.activeOrg, "threads:share");
  const ownerLabel = formatDockyardOwnerLabel(sharing);

  if (!isOwner) {
    if (sharing.myRole === "none") return null;
    return (
      <div
        className="flex shrink-0 items-center gap-1.5"
        data-dockyard-thread-role={sharing.myRole}
        data-dockyard-thread-readonly={sharing.myRole === "view" ? "true" : undefined}
      >
        {sharing.myRole === "collaborate" ? (
          <Badge variant="info" size="sm">
            <T>
              Collaborating · <Var>{ownerLabel}</Var>
            </T>
          </Badge>
        ) : (
          <Badge variant="secondary" size="sm">
            <T>
              View only · <Var>{ownerLabel}</Var>
            </T>
          </Badge>
        )}
        <Button
          size="xs"
          variant="default"
          disabled={forkAction.busy}
          onClick={() => void forkAction.handleFork()}
        >
          {forkAction.busy ? <Spinner size="xs" /> : <GitForkIcon />}
          {forkAction.busy ? <T>Forking…</T> : <T>Fork</T>}
        </Button>
      </div>
    );
  }

  if (!canShareThread) {
    return null;
  }

  const membersByUserId = new Map<string, DockyardOrgMember>();
  const otherOrgMembers: DockyardOrgMember[] = [];
  for (const member of context.members ?? []) {
    if (!member.user_sub) continue;
    membersByUserId.set(member.user_sub, member);
    if (member.user_sub !== context.user.userId && member.status === "active") {
      otherOrgMembers.push(member);
    }
  }

  const grantedUserIds = new Set(sharing.grants.map((grant) => grant.userId));
  const addableMembers = otherOrgMembers.filter(
    (member) => member.user_sub !== null && !grantedUserIds.has(member.user_sub),
  );

  const hasCollaborate =
    sharing.orgRole === "collaborate" ||
    sharing.grants.some((grant) => grant.role === "collaborate");
  const isShared = sharing.orgRole !== "none" || sharing.grants.length > 0;

  const commitSharing = async (
    nextOrgRole: DockyardThreadOrgRole,
    nextGrants: ReadonlyArray<DockyardThreadGrant>,
    successMessage: string,
  ) => {
    if (busy) return;
    setBusy(true);
    const payload = buildDockyardSharingPayload(nextOrgRole, nextGrants);
    const result = await updateDockyardThreadSharing(threadId, payload);
    setBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update thread sharing`,
        description: result.error,
      });
      return;
    }
    applyDockyardThreadSharingUpdate(result.data);
    toastManager.add({
      type: "success",
      title: successMessage,
    });
  };

  const handleOrgRoleSelect = async (nextOrgRole: DockyardThreadOrgRole) => {
    if (busy || sharing.orgRole === nextOrgRole) return;
    const message =
      nextOrgRole === "collaborate"
        ? gt`Organization can now collaborate on this thread`
        : nextOrgRole === "view"
          ? gt`Thread shared read-only with ${{ org: context.activeOrg.name }}`
          : sharing.grants.length > 0
            ? gt`Removed organization-wide access`
            : gt`Thread is now private`;
    await commitSharing(nextOrgRole, sharing.grants, message);
  };

  const handleAddGrant = async (userId: string, role: DockyardThreadGrantRole) => {
    if (busy || grantedUserIds.has(userId)) return;
    const nextGrants: DockyardThreadGrant[] = [...sharing.grants, { userId, role }];
    const memberLabel = resolveMemberLabel(membersByUserId.get(userId), userId);
    const message =
      role === "collaborate"
        ? gt`Added ${{ member: memberLabel }} as collaborator`
        : gt`Shared read-only with ${{ member: memberLabel }}`;
    await commitSharing(sharing.orgRole, nextGrants, message);
  };

  const handleUpdateGrantRole = async (userId: string, role: DockyardThreadGrantRole) => {
    const existing = sharing.grants.find((grant) => grant.userId === userId);
    if (busy || !existing || existing.role === role) return;
    const nextGrants = sharing.grants.map((grant) =>
      grant.userId === userId ? { ...grant, role } : grant,
    );
    const memberLabel = resolveMemberLabel(membersByUserId.get(userId), userId);
    const message =
      role === "collaborate"
        ? gt`Updated ${{ member: memberLabel }} to collaborate`
        : gt`Updated ${{ member: memberLabel }} to view only`;
    await commitSharing(sharing.orgRole, nextGrants, message);
  };

  const handleRemoveGrant = async (userId: string) => {
    if (busy) return;
    const nextGrants = sharing.grants.filter((grant) => grant.userId !== userId);
    const memberLabel = resolveMemberLabel(membersByUserId.get(userId), userId);
    await commitSharing(
      sharing.orgRole,
      nextGrants,
      gt`Removed ${{ member: memberLabel }} from thread`,
    );
  };

  const handleCopyLink = () => {
    if (typeof window === "undefined") return;
    void navigator.clipboard.writeText(window.location.href).then(
      () => {
        toastManager.add({
          type: "success",
          title: gt`Thread link copied`,
        });
      },
      () => {
        toastManager.add({
          type: "error",
          title: gt`Could not copy thread link`,
        });
      },
    );
  };

  const orgOptions: ReadonlyArray<{
    readonly role: DockyardThreadOrgRole;
    readonly icon: typeof LockIcon;
    readonly title: string;
    readonly description: string;
  }> = [
    {
      role: "none",
      icon: LockIcon,
      title: gt`Private`,
      description: gt`Only you (plus any specific people below)`,
    },
    {
      role: "view",
      icon: EyeIcon,
      title: gt`Org: View only`,
      description: gt`Everyone in org can watch live & fork`,
    },
    {
      role: "collaborate",
      icon: UsersIcon,
      title: gt`Org: Collaborate`,
      description: gt`Everyone in org can co-drive, steer & approve`,
    },
  ];

  const triggerLabel = !isShared
    ? gt`Share`
    : hasCollaborate
      ? gt`Shared · Collab`
      : gt`Shared · View`;

  return (
    <div className="flex shrink-0 items-center gap-1.5" data-dockyard-thread-share="true">
      <Popover>
        <PopoverTrigger
          render={
            <Button size="xs" variant="outline" disabled={busy} aria-label={gt`Share thread`} />
          }
        >
          {busy ? (
            <Spinner size="xs" />
          ) : !isShared ? (
            <LockIcon />
          ) : hasCollaborate ? (
            <UsersIcon />
          ) : (
            <EyeIcon />
          )}
          {triggerLabel}
        </PopoverTrigger>
        <PopoverPopup align="end" width="md" padding="compact">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <PopoverTitle>
                <T>Share thread</T>
              </PopoverTitle>
              <span className="truncate text-2xs text-muted-foreground">
                {context.activeOrg.name}
              </span>
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-muted-foreground">
                <T>Organization access</T>
              </span>
              <div
                role="radiogroup"
                aria-label={gt`Organization access`}
                className="flex flex-col gap-1"
              >
                {orgOptions.map((option) => {
                  const Icon = option.icon;
                  const selected = sharing.orgRole === option.role;
                  return (
                    <button
                      key={option.role}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={busy}
                      onClick={() => void handleOrgRoleSelect(option.role)}
                      className={cn(
                        "flex w-full cursor-pointer items-start gap-2.5 rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
                        selected
                          ? "border-primary/40 bg-primary/8 text-foreground"
                          : "border-transparent bg-transparent text-foreground hover:bg-accent/60",
                      )}
                    >
                      <Icon
                        aria-hidden="true"
                        className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block text-xs font-medium leading-snug">
                          {option.title}
                        </span>
                        <span className="block text-2xs leading-snug text-muted-foreground">
                          {option.description}
                        </span>
                      </span>
                      {selected ? (
                        <CheckIcon
                          aria-hidden="true"
                          className="mt-0.5 size-3.5 shrink-0 text-primary"
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>
              {hasCollaborate ? (
                <p className="mt-1 rounded-md bg-muted/50 px-2.5 py-1.5 text-2xs text-muted-foreground">
                  <T>Collaborators run turns inside your thread sandbox.</T>
                </p>
              ) : null}
            </div>

            {otherOrgMembers.length > 0 || sharing.grants.length > 0 ? (
              <div className="flex flex-col gap-2 border-t border-border/60 pt-2.5">
                <span className="text-2xs font-medium text-muted-foreground">
                  <T>Specific people</T>
                </span>
                {sharing.grants.length > 0 ? (
                  <div className="flex max-h-40 flex-col gap-1.5 overflow-y-auto">
                    {sharing.grants.map((grant) => {
                      const member = membersByUserId.get(grant.userId);
                      const label = resolveMemberLabel(member, grant.userId);
                      return (
                        <div
                          key={grant.userId}
                          className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-2 py-1.5"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <MemberAvatar displayName={label} avatarUrl={member?.avatarUrl} />
                            <span className="truncate text-xs text-foreground">{label}</span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <Menu>
                              <MenuTrigger
                                render={
                                  <Button
                                    size="micro"
                                    variant="outline"
                                    disabled={busy}
                                    aria-label={gt`Change role for ${{ member: label }}`}
                                  />
                                }
                              >
                                {grant.role === "collaborate" ? gt`Collaborate` : gt`View`}
                                <ChevronDownIcon />
                              </MenuTrigger>
                              <MenuPopup align="end">
                                <MenuItem
                                  onClick={() => void handleUpdateGrantRole(grant.userId, "view")}
                                >
                                  <EyeIcon />
                                  <span className="flex-1">
                                    <T>View</T>
                                  </span>
                                  {grant.role === "view" ? <CheckIcon /> : null}
                                </MenuItem>
                                <MenuItem
                                  onClick={() =>
                                    void handleUpdateGrantRole(grant.userId, "collaborate")
                                  }
                                >
                                  <UsersIcon />
                                  <span className="flex-1">
                                    <T>Collaborate</T>
                                  </span>
                                  {grant.role === "collaborate" ? <CheckIcon /> : null}
                                </MenuItem>
                              </MenuPopup>
                            </Menu>
                            <Button
                              size="icon-micro"
                              variant="ghost-muted"
                              disabled={busy}
                              aria-label={gt`Remove ${{ member: label }}`}
                              onClick={() => void handleRemoveGrant(grant.userId)}
                            >
                              <XIcon />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                {addableMembers.length > 0 ? (
                  <div className="flex items-center justify-between gap-1.5">
                    <Menu>
                      <MenuTrigger render={<Button size="xs" variant="outline" disabled={busy} />}>
                        <UserPlusIcon />
                        <T>Add person</T>
                      </MenuTrigger>
                      <MenuPopup align="start">
                        {addableMembers.map((member) => {
                          const userId = member.user_sub;
                          if (!userId) return null;
                          const label = resolveMemberLabel(member, userId);
                          return (
                            <MenuItem
                              key={member.id}
                              onClick={() => void handleAddGrant(userId, addGrantRole)}
                            >
                              <MemberAvatar displayName={label} avatarUrl={member.avatarUrl} />
                              <span className="flex-1 truncate">{label}</span>
                            </MenuItem>
                          );
                        })}
                      </MenuPopup>
                    </Menu>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="micro"
                        variant={addGrantRole === "view" ? "secondary" : "ghost-muted"}
                        disabled={busy}
                        onClick={() => setAddGrantRole("view")}
                      >
                        <T>View</T>
                      </Button>
                      <Button
                        size="micro"
                        variant={addGrantRole === "collaborate" ? "secondary" : "ghost-muted"}
                        disabled={busy}
                        onClick={() => setAddGrantRole("collaborate")}
                      >
                        <T>Collaborate</T>
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="flex items-center justify-end border-t border-border/60 pt-2">
              <Button size="xs" variant="outline" onClick={handleCopyLink}>
                <Link2Icon />
                <T>Copy link</T>
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}
