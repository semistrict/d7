import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  LockIcon,
  LogOutIcon,
  RefreshCwIcon,
  SettingsIcon,
  UnlinkIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { dockyardLink } from "~/cloud/dockyardLink";
import { isDockyardCloud } from "~/cloud/publicConfig";
import { requestConfirmDialog } from "~/confirmDialog";
import { ensureLocalApi } from "~/localApi";
import { usePrimaryEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  primaryLinkIsAppSignIn,
  setLocalDockyardLinkState,
  useLocalDockyardLinkState,
} from "../settings/DockyardMachines";
import {
  clearDockyardContext,
  DOCKYARD_ORIGIN,
  getDockyardContextError,
  getDockyardContextSnapshot,
  getDockyardTeamDetail,
  listDockyardTeams,
  logoutDockyardSession,
  refreshDockyardContextNow,
  reloadDockyardWorkspace,
  subscribeDockyardContext,
  switchDockyardOrg,
  syncDockyardOrg,
  updateDockyardProfile,
  type DockyardContext,
  type DockyardTeam,
  type DockyardTeamDetail,
} from "~/lib/dockyardApi";
import { DockyardMemberAvatar, formatDockyardMemberLabel } from "./DockyardMemberAvatar";
import { DockyardSignInSidebarItem, useDockyardSignInOffered } from "./DockyardSignInLink";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

type OrgDirectoryTab = "teams" | "members";

function sortTeamsWithYoursFirst(teams: ReadonlyArray<DockyardTeam>): ReadonlyArray<DockyardTeam> {
  return [...teams].toSorted((a, b) => {
    if (a.isMember !== b.isMember) return a.isMember ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function isOwnerOrAdminRole(role: string, isAdmin?: boolean): boolean {
  if (isAdmin) return true;
  const normalized = role.toLowerCase();
  return normalized === "owner" || normalized === "admin";
}

export function useDockyardContext() {
  return useSyncExternalStore(subscribeDockyardContext, getDockyardContextSnapshot, () => null);
}

function LocalDockyardAccountSwitcher() {
  const gt = useGT();
  const navigate = useNavigate();
  const primary = usePrimaryEnvironment();
  const environmentId = primary?.environmentId ?? null;
  const linkState = useLocalDockyardLinkState(environmentId);
  const signInOffered = useDockyardSignInOffered();
  const command = useAtomCommand(dockyardLink, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  if (
    isDockyardCloud() ||
    !primaryLinkIsAppSignIn() ||
    !environmentId ||
    linkState?.status !== "linked"
  ) {
    return signInOffered ? (
      <SidebarMenu data-dockyard-org-switcher="signed-out">
        <DockyardSignInSidebarItem />
      </SidebarMenu>
    ) : null;
  }

  const account = linkState.account;
  const displayName = account?.displayName?.trim() || "";
  const login = account?.login?.trim().replace(/^@+/, "") || "";
  const primaryText = displayName || (login ? `@${login}` : gt`Dockyard 7`);
  const secondaryText = login
    ? gt`${{ login: `@${login}` }} · Dockyard 7`
    : gt`Dockyard 7 · Connected`;
  const groupLabel = login ? `@${login}` : gt`Dockyard 7`;
  const cloudOrigin = linkState.origin ?? DOCKYARD_ORIGIN;

  const handleOpenDockyard = () => {
    void ensureLocalApi()
      .shell.openExternal(cloudOrigin)
      .catch(() => {
        toastManager.add({
          type: "error",
          title: gt`Could not open Dockyard 7`,
        });
      });
  };

  const handleOpenConnectionSettings = () => {
    void navigate({ to: "/settings/connections" });
  };

  const handleSignOut = async () => {
    if (busy) return;
    setBusy(true);
    const result = await command({ target: { environmentId }, action: "signOut" });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not sign out`,
      });
      return;
    }
    setLocalDockyardLinkState(environmentId, result.value);
  };

  const handleUnlink = async () => {
    if (busy) return;
    const label = primary?.label ?? gt`This machine`;
    const confirmed = await requestConfirmDialog(
      gt`Unlink ${{ label }} and delete its history from D7? Local data will stay on the machine.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setBusy(true);
    const result = await command({ target: { environmentId }, action: "unlink" });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not unlink this machine`,
      });
      return;
    }
    setLocalDockyardLinkState(environmentId, result.value);
  };

  return (
    <div data-dockyard-org-switcher="local">
      <SidebarMenu>
        <SidebarMenuItem>
          <Menu>
            <MenuTrigger
              render={<SidebarMenuButton size="lg" aria-label={gt`Dockyard 7 account menu`} />}
            >
              <DockyardMemberAvatar
                displayName={primaryText}
                avatarUrl={account?.avatarUrl}
                size="md"
                alt={primaryText}
              />
              <div className="grid min-w-0 flex-1 text-left leading-tight">
                <span className="truncate text-xs font-medium text-foreground">{primaryText}</span>
                <span className="truncate text-2xs text-muted-foreground">{secondaryText}</span>
              </div>
              <ChevronsUpDownIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
            </MenuTrigger>
            <MenuPopup align="start" side="top">
              <MenuGroup>
                <MenuGroupLabel>{groupLabel}</MenuGroupLabel>
                <MenuItem onClick={handleOpenDockyard}>
                  <ExternalLinkIcon />
                  <T>Open Dockyard 7</T>
                </MenuItem>
                <MenuItem onClick={handleOpenConnectionSettings}>
                  <SettingsIcon />
                  <T>Connection settings</T>
                </MenuItem>
              </MenuGroup>
              <MenuSeparator />
              <MenuItem disabled={busy} onClick={() => void handleSignOut()}>
                <LogOutIcon />
                <T>Sign out</T>
              </MenuItem>
              <MenuItem variant="destructive" disabled={busy} onClick={() => void handleUnlink()}>
                <UnlinkIcon />
                <T>Unlink this machine</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </SidebarMenuItem>
      </SidebarMenu>
    </div>
  );
}

export function DockyardOrgSwitcher() {
  const context = useDockyardContext();
  const contextError = useSyncExternalStore(
    subscribeDockyardContext,
    getDockyardContextError,
    () => null,
  );
  const gt = useGT();
  if (!context) {
    if (!contextError) {
      return isDockyardCloud() ? null : <LocalDockyardAccountSwitcher />;
    }
    return (
      <div data-dockyard-org-switcher="error">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size="lg"
              onClick={() => {
                void refreshDockyardContextNow();
              }}
              title={contextError}
            >
              <RefreshCwIcon className="size-4 shrink-0 text-muted-foreground" />
              <div className="grid min-w-0 flex-1 text-left leading-tight">
                <span className="truncate text-xs font-medium text-foreground">{gt`Retry`}</span>
                <span className="truncate text-2xs text-muted-foreground">{contextError}</span>
              </div>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </div>
    );
  }
  return <DockyardOrgSwitcherConnected context={context} />;
}

function OrgTeamsAndMembersDialog({
  open,
  context,
  onClose,
  syncing,
  onSyncFromForge,
}: {
  readonly open: boolean;
  readonly context: DockyardContext;
  readonly onClose: () => void;
  readonly syncing: boolean;
  readonly onSyncFromForge: () => Promise<void>;
}) {
  const gt = useGT();
  const defaultTab: OrgDirectoryTab =
    context.teams.length > 0 || !context.activeOrg.isPersonal ? "teams" : "members";
  const [tab, setTab] = useState<OrgDirectoryTab>(defaultTab);
  const [fetchedTeams, setFetchedTeams] = useState<ReadonlyArray<DockyardTeam> | null>(null);
  const [loadingTeams, setLoadingTeams] = useState(open);
  const [expandedSlug, setExpandedSlug] = useState<string | null>(null);
  const [teamDetailsBySlug, setTeamDetailsBySlug] = useState<
    Readonly<Record<string, DockyardTeamDetail>>
  >({});
  const [loadingTeamSlug, setLoadingTeamSlug] = useState<string | null>(null);
  const [displayNameInput, setDisplayNameInput] = useState(context.user.displayName);
  const [savingProfile, setSavingProfile] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const teamsSource = fetchedTeams ?? context.teams;
  const sortedTeams = sortTeamsWithYoursFirst(teamsSource);
  const forgeName = context.forge.displayName;
  const externalManageUrl =
    tab === "teams"
      ? context.forge.teamsUrl || context.forge.orgUrl
      : context.forge.membersUrl || context.forge.orgUrl;

  const refreshTeamsList = async () => {
    setLoadingTeams(true);
    const result = await listDockyardTeams();
    setLoadingTeams(false);
    if (result.ok) {
      setFetchedTeams(result.data.teams);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads fresh team list when the Org & Teams dialog opens
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void listDockyardTeams().then((result) => {
      if (cancelled) return;
      setLoadingTeams(false);
      if (result.ok) {
        setFetchedTeams(result.data.teams);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const handleToggleTeam = async (team: DockyardTeam) => {
    if (expandedSlug === team.slug) {
      setExpandedSlug(null);
      return;
    }
    setExpandedSlug(team.slug);
    setDialogError(null);
    if (teamDetailsBySlug[team.slug]) return;
    setLoadingTeamSlug(team.slug);
    const result = await getDockyardTeamDetail(team.slug);
    setLoadingTeamSlug((current) => (current === team.slug ? null : current));
    if (!result.ok) {
      setDialogError(result.error);
      return;
    }
    setTeamDetailsBySlug((prev) => ({
      ...prev,
      [team.slug]: result.data,
    }));
  };

  const handleSyncClick = async () => {
    setDialogError(null);
    setTeamDetailsBySlug({});
    await onSyncFromForge();
    await refreshTeamsList();
  };

  const handleSaveDisplayName = async () => {
    const trimmed = displayNameInput.trim();
    if (!trimmed || savingProfile || trimmed === context.user.displayName) return;
    setSavingProfile(true);
    setDialogError(null);
    const result = await updateDockyardProfile(trimmed);
    setSavingProfile(false);
    if (!result.ok) {
      setDialogError(result.error);
      return;
    }
    setDisplayNameInput(result.data.displayName);
    toastManager.add({
      type: "success",
      title: gt`Updated display name`,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !syncing) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <div className="flex flex-wrap items-start justify-between gap-2 pr-8">
            <div className="min-w-0">
              <DialogTitle>
                <T>
                  Teams &amp; members · <Var>{context.activeOrg.name}</Var>
                </T>
              </DialogTitle>
              <DialogDescription>
                <T>
                  Synced from <Var>{forgeName}</Var>.
                </T>
              </DialogDescription>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                disabled={syncing}
                aria-busy={syncing}
                onClick={() => void handleSyncClick()}
              >
                {syncing ? <Spinner size="xs" /> : <RefreshCwIcon />}
                <T>
                  Sync from <Var>{forgeName}</Var>
                </T>
              </Button>
              {externalManageUrl ? (
                <Button
                  size="xs"
                  variant="ghost"
                  render={
                    <a href={externalManageUrl} target="_blank" rel="noopener noreferrer">
                      <ExternalLinkIcon />
                      <T>
                        Manage on <Var>{forgeName}</Var>
                      </T>
                    </a>
                  }
                />
              ) : null}
            </div>
          </div>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="xs"
                variant={tab === "teams" ? "default" : "outline"}
                onClick={() => setTab("teams")}
              >
                <UsersIcon />
                <T>Teams</T>
                <Badge variant="secondary" size="sm">
                  {sortedTeams.length}
                </Badge>
              </Button>
              <Button
                size="xs"
                variant={tab === "members" ? "default" : "outline"}
                onClick={() => setTab("members")}
              >
                <UserIcon />
                <T>Members</T>
                <Badge variant="secondary" size="sm">
                  {context.members.length}
                </Badge>
              </Button>
            </div>

            {tab === "teams" ? (
              <div className="flex max-h-80 flex-col gap-2 overflow-y-auto">
                {loadingTeams && sortedTeams.length === 0 ? (
                  <p className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Spinner size="xs" tone="muted" />
                    <T>
                      Loading teams from <Var>{forgeName}</Var>…
                    </T>
                  </p>
                ) : sortedTeams.length === 0 ? (
                  <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                    {context.activeOrg.isPersonal ? (
                      <T>
                        Personal workspaces do not have teams. Switch to a <Var>{forgeName}</Var>{" "}
                        organization to collaborate with teams.
                      </T>
                    ) : (
                      <T>
                        No teams synced yet for <Var>{context.activeOrg.name}</Var>. Sync from{" "}
                        <Var>{forgeName}</Var> or create a team there.
                      </T>
                    )}
                  </div>
                ) : (
                  sortedTeams.map((team) => {
                    const isExpanded = expandedSlug === team.slug;
                    const detail = teamDetailsBySlug[team.slug] ?? null;
                    const isLoadingDetail = loadingTeamSlug === team.slug;
                    return (
                      <div
                        key={team.teamId}
                        className="rounded-md border border-border bg-card text-xs"
                      >
                        <button
                          type="button"
                          onClick={() => void handleToggleTeam(team)}
                          aria-expanded={isExpanded}
                          className="flex w-full cursor-pointer items-start justify-between gap-2 rounded-md p-2.5 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <div className="flex min-w-0 items-start gap-2">
                            {isExpanded ? (
                              <ChevronDownIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronRightIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                            )}
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate font-medium text-foreground">
                                  {team.name}
                                </span>
                                <span className="font-mono text-2xs text-muted-foreground">
                                  @{team.slug}
                                </span>
                                {team.isMember ? (
                                  <Badge variant="info" size="sm">
                                    <T>Yours</T>
                                  </Badge>
                                ) : null}
                                <Badge variant="outline" size="sm">
                                  {team.privacy === "secret" ? <LockIcon /> : null}
                                  {team.privacy}
                                </Badge>
                              </div>
                              {team.description ? (
                                <p className="line-clamp-2 text-2xs text-muted-foreground">
                                  {team.description}
                                </p>
                              ) : null}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-2 text-2xs tabular-nums text-muted-foreground">
                            <span>
                              {gt`${plural(
                                { count: team.memberCount },
                                {
                                  one: part`${{ count: team.memberCount }} member`,
                                  other: part`${{ count: team.memberCount }} members`,
                                },
                              )}`}
                            </span>
                            <span>·</span>
                            <span>
                              {gt`${plural(
                                { count: team.repoCount },
                                {
                                  one: part`${{ count: team.repoCount }} repo`,
                                  other: part`${{ count: team.repoCount }} repos`,
                                },
                              )}`}
                            </span>
                          </div>
                        </button>

                        {isExpanded ? (
                          <div className="space-y-3 border-t border-border px-3 py-2.5">
                            {isLoadingDetail ? (
                              <p className="flex items-center gap-2 text-2xs text-muted-foreground">
                                <Spinner size="xs" tone="muted" />
                                <T>Loading team members and repositories…</T>
                              </p>
                            ) : detail ? (
                              <>
                                <div className="space-y-1.5">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                                      <T>Members</T>
                                    </span>
                                    {team.htmlUrl ? (
                                      <a
                                        href={team.htmlUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-1 text-2xs text-muted-foreground hover:text-foreground hover:underline"
                                      >
                                        <T>
                                          Open on <Var>{forgeName}</Var>
                                        </T>
                                        <ExternalLinkIcon className="size-3" />
                                      </a>
                                    ) : null}
                                  </div>
                                  {detail.members.length === 0 ? (
                                    <p className="text-2xs text-muted-foreground">
                                      <T>No members in this team.</T>
                                    </p>
                                  ) : (
                                    <div className="flex flex-wrap gap-1.5">
                                      {detail.members.map((member) => {
                                        const label = formatDockyardMemberLabel(member);
                                        return (
                                          <div
                                            key={member.userId}
                                            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/30 py-0.5 pr-2 pl-1 text-2xs"
                                          >
                                            <DockyardMemberAvatar
                                              displayName={label}
                                              avatarUrl={member.avatarUrl}
                                              size="xs"
                                            />
                                            <span className="font-medium text-foreground">
                                              {label}
                                            </span>
                                            <span className="font-mono text-muted-foreground">
                                              @{member.login}
                                            </span>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                </div>

                                <div className="space-y-1.5">
                                  <span className="block text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                                    <T>Repositories</T>
                                  </span>
                                  {detail.repos.length === 0 ? (
                                    <p className="text-2xs text-muted-foreground">
                                      <T>No repositories assigned to this team.</T>
                                    </p>
                                  ) : (
                                    <div className="space-y-1">
                                      {detail.repos.map((repo) => (
                                        <div
                                          key={repo.fullName}
                                          className="flex items-center justify-between gap-2 rounded-sm border border-border/70 px-2 py-1.5"
                                        >
                                          <div className="min-w-0">
                                            <div className="flex items-center gap-1.5">
                                              <FolderGit2Icon className="size-3.5 shrink-0 text-muted-foreground" />
                                              <span className="truncate font-medium text-foreground">
                                                {repo.fullName}
                                              </span>
                                              <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                                                {repo.defaultBranch}
                                              </span>
                                            </div>
                                            {repo.description ? (
                                              <p className="truncate text-2xs text-muted-foreground">
                                                {repo.description}
                                              </p>
                                            ) : null}
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              </>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <div className="flex max-h-64 flex-col gap-1.5 overflow-y-auto">
                  {context.members.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      <T>No members synced yet.</T>
                    </p>
                  ) : (
                    context.members.map((member) => {
                      const isSelf = member.userId === context.user.userId;
                      const label = formatDockyardMemberLabel(member);
                      const isOwner = isOwnerOrAdminRole(member.role);
                      return (
                        <div
                          key={member.userId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border px-2.5 py-2 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <DockyardMemberAvatar
                              displayName={label}
                              avatarUrl={member.avatarUrl}
                              size="sm"
                              alt={label}
                            />
                            <div className="flex min-w-0 flex-col">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-medium text-foreground">
                                  {label}
                                </span>
                                {isSelf ? (
                                  <Badge variant="secondary" size="sm">
                                    <T>You</T>
                                  </Badge>
                                ) : null}
                              </div>
                              <span className="truncate font-mono text-3xs text-muted-foreground">
                                @{member.login}
                              </span>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center justify-end gap-1">
                            {(member.teamSlugs ?? []).map((slug) => (
                              <Badge key={slug} variant="secondary" size="sm">
                                @{slug}
                              </Badge>
                            ))}
                            <Badge variant={isOwner ? "info" : "outline"} size="sm">
                              {isOwner ? <T>Owner</T> : <T>Member</T>}
                            </Badge>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/20 p-2.5">
                  <span className="text-xs font-medium text-foreground">
                    <T>Display name</T>
                  </span>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <Input
                        aria-label={gt`Display name`}
                        placeholder={gt`How teammates see you in shared threads`}
                        value={displayNameInput}
                        onChange={(event) => setDisplayNameInput(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void handleSaveDisplayName();
                        }}
                      />
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={
                        savingProfile ||
                        displayNameInput.trim().length === 0 ||
                        displayNameInput.trim() === context.user.displayName
                      }
                      aria-busy={savingProfile}
                      onClick={() => void handleSaveDisplayName()}
                    >
                      {savingProfile ? <Spinner size="xs" /> : null}
                      <T>Save</T>
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {dialogError ? (
              <p role="alert" className="text-xs text-destructive">
                {dialogError}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="ghost" disabled={syncing} onClick={onClose}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DockyardOrgSwitcherConnected({ context }: { readonly context: DockyardContext }) {
  const gt = useGT();
  const navigate = useNavigate();
  const primary = usePrimaryEnvironment();
  const primaryEnvironmentId = primary?.environmentId ?? null;
  const linkState = useLocalDockyardLinkState(primaryEnvironmentId);
  const linkCommand = useAtomCommand(dockyardLink, { reportFailure: false });
  const isCloud = isDockyardCloud();
  const [teamDialogOpen, setTeamDialogOpen] = useState(false);
  const [syncingOrg, setSyncingOrg] = useState(false);
  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const forgeName = context.forge.displayName;
  const webOrigin =
    linkState?.origin && linkState.origin !== DOCKYARD_ORIGIN
      ? linkState.origin
      : context.activeOrg.slug
        ? `https://${context.activeOrg.slug}.d7.semistrict.com`
        : DOCKYARD_ORIGIN;

  const handleSwitchOrg = async (orgId: string) => {
    if (orgId === context.activeOrg.orgId || switchingOrgId !== null) return;
    setSwitchingOrgId(orgId);
    const result = await switchDockyardOrg(orgId);
    if (!result.ok) {
      setSwitchingOrgId(null);
      toastManager.add({
        type: "error",
        title: gt`Could not switch organization`,
        description: result.error,
      });
      return;
    }
    if (result.data.redirectUrl) {
      await reloadDockyardWorkspace(result.data.redirectUrl);
      return;
    }
    await refreshDockyardContextNow();
    setSwitchingOrgId(null);
    toastManager.add({
      type: "success",
      title: gt`Switched to ${{ org: result.data.org.name }}`,
    });
  };

  const handleOpenOnWeb = () => {
    void ensureLocalApi()
      .shell.openExternal(webOrigin)
      .catch(() => {
        toastManager.add({
          type: "error",
          title: gt`Could not open Dockyard 7`,
        });
      });
  };

  const handleSignOut = async () => {
    if (isCloud) {
      await logoutDockyardSession();
      return;
    }
    if (signingOut || !primaryEnvironmentId) return;
    setSigningOut(true);
    const result = await linkCommand({
      target: { environmentId: primaryEnvironmentId },
      action: "signOut",
    });
    setSigningOut(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not sign out`,
      });
      return;
    }
    setLocalDockyardLinkState(primaryEnvironmentId, result.value);
    clearDockyardContext();
  };

  const handleSyncFromForge = async () => {
    if (syncingOrg) return;
    setSyncingOrg(true);
    const result = await syncDockyardOrg();
    if (!result.ok) {
      setSyncingOrg(false);
      toastManager.add({
        type: "error",
        title: gt`Could not sync from ${{ forge: forgeName }}`,
        description: result.error,
      });
      return;
    }
    await refreshDockyardContextNow();
    setSyncingOrg(false);
    toastManager.add({
      type: "success",
      title: gt`Synced from ${{ forge: forgeName }}`,
    });
  };

  const userLabel = formatDockyardMemberLabel(context.user);
  const userHandle = context.user.login || context.user.githubLogin || context.user.username;
  const activeOrgRoleLabel = isOwnerOrAdminRole(context.activeOrg.role, context.activeOrg.isAdmin)
    ? gt`Owner`
    : gt`Member`;
  const orgWorkspaces = context.orgs.filter((org) => !org.isPersonal);
  const personalWorkspaces = context.orgs.filter((org) => org.isPersonal);
  const orderedOrgs = [...orgWorkspaces, ...personalWorkspaces];

  return (
    <div data-dockyard-org-switcher="true">
      <SidebarMenu>
        <SidebarMenuItem>
          <Menu>
            <MenuTrigger
              render={
                <SidebarMenuButton size="lg" aria-label={gt`Account and organization menu`} />
              }
            >
              <DockyardMemberAvatar
                displayName={userLabel}
                avatarUrl={context.user.avatarUrl}
                size="md"
                alt={userLabel}
              />
              <div className="grid min-w-0 flex-1 text-left leading-tight">
                <span className="truncate text-xs font-medium text-foreground">{userLabel}</span>
                <span className="truncate text-2xs text-muted-foreground">
                  {context.activeOrg.slug} · {activeOrgRoleLabel}
                </span>
              </div>
              <ChevronsUpDownIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
            </MenuTrigger>
            <MenuPopup align="start" side="top">
              <MenuGroup>
                <MenuGroupLabel>
                  <T>
                    Signed in with <Var>{forgeName}</Var> (<Var>{`@${userHandle}`}</Var>)
                  </T>
                </MenuGroupLabel>
                {orderedOrgs.map((org) => {
                  const orgRoleLabel = org.isPersonal
                    ? gt`Personal`
                    : isOwnerOrAdminRole(org.role, org.isAdmin)
                      ? gt`Owner`
                      : gt`Member`;
                  return (
                    <MenuItem key={org.orgId} onClick={() => void handleSwitchOrg(org.orgId)}>
                      <DockyardMemberAvatar
                        displayName={org.name}
                        avatarUrl={org.avatarUrl}
                        size="xs"
                      />
                      <span className="flex-1 truncate">{org.name}</span>
                      <Badge variant={org.isPersonal ? "secondary" : "outline"} size="sm">
                        {orgRoleLabel}
                      </Badge>
                      {org.orgId === context.activeOrg.orgId ? <CheckIcon /> : null}
                    </MenuItem>
                  );
                })}
                <MenuItem disabled={syncingOrg} onClick={() => void handleSyncFromForge()}>
                  {syncingOrg ? <Spinner size="xs" /> : <RefreshCwIcon />}
                  <T>
                    Sync from <Var>{forgeName}</Var>
                  </T>
                </MenuItem>
              </MenuGroup>
              <MenuSeparator />
              <MenuItem onClick={() => setTeamDialogOpen(true)}>
                <UsersIcon />
                <T>Teams &amp; members</T>
              </MenuItem>
              {!isCloud ? (
                <>
                  <MenuItem onClick={handleOpenOnWeb}>
                    <ExternalLinkIcon />
                    <T>Open on web</T>
                  </MenuItem>
                  <MenuItem onClick={() => void navigate({ to: "/settings/connections" })}>
                    <SettingsIcon />
                    <T>Connection settings</T>
                  </MenuItem>
                </>
              ) : null}
              <MenuSeparator />
              <MenuItem disabled={signingOut} onClick={() => void handleSignOut()}>
                <LogOutIcon />
                <T>Sign out</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </SidebarMenuItem>
      </SidebarMenu>

      <OrgTeamsAndMembersDialog
        key={`${context.activeOrg.orgId}:${teamDialogOpen ? "open" : "closed"}`}
        open={teamDialogOpen}
        context={context}
        onClose={() => setTeamDialogOpen(false)}
        syncing={syncingOrg}
        onSyncFromForge={handleSyncFromForge}
      />
    </div>
  );
}
