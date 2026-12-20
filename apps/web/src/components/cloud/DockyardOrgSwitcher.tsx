import { ProviderInstanceId } from "@t3tools/contracts";
import { buildPairingAppLink, setPairingTokenOnUrl } from "@t3tools/shared/remote";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  KeyRoundIcon,
  LockIcon,
  LogOutIcon,
  RefreshCwIcon,
  SettingsIcon,
  SmartphoneIcon,
  UnlinkIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { dockyardLink } from "~/cloud/linkEnvironmentAtoms";
import { isDockyardCloud } from "~/cloud/publicConfig";
import { DOCKYARD_OPEN_ADD_REPO_EVENT } from "~/commandPaletteBus";
import { requestConfirmDialog } from "~/confirmDialog";
import { isElectron } from "~/env";
import { isLoopbackHostname } from "~/environments/primary/target";
import { ensureLocalApi } from "~/localApi";
import { usePrimaryEnvironment } from "~/state/environments";
import { primaryServerConfigAtom, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { setLocalDockyardLinkState, useLocalDockyardLinkState } from "../settings/DockyardMachines";
import {
  addDockyardProject,
  createDockyardPairingToken,
  getDockyardContextError,
  getDockyardContextSnapshot,
  getDockyardTeamDetail,
  hasDockyardOrgPermission,
  listDockyardGitHubRepos,
  listDockyardTeams,
  logoutDockyardSession,
  refreshDockyardContextNow,
  reloadDockyardWorkspace,
  subscribeDockyardContext,
  switchDockyardOrg,
  syncDockyardOrg,
  updateDockyardProfile,
  type DockyardContext,
  type DockyardGitHubRepo,
  type DockyardPairingToken,
  type DockyardTeam,
  type DockyardTeamDetail,
} from "~/lib/dockyardApi";
import { DockyardMemberAvatar, formatDockyardMemberLabel } from "./DockyardMemberAvatar";
import { DockyardProviderConnectPanel } from "./DockyardProviderConnectPanel";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { QRCodeSvg } from "../ui/qr-code";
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

type ActiveDialog = "team" | "add-repo" | "providers" | "pair-device" | null;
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

const DEFAULT_DOCKYARD_ORIGIN = "https://d7.semistrict.com";

function LocalDockyardAccountSwitcher() {
  const gt = useGT();
  const navigate = useNavigate();
  const primary = usePrimaryEnvironment();
  const environmentId = primary?.environmentId ?? null;
  const linkState = useLocalDockyardLinkState(environmentId);
  const command = useAtomCommand(dockyardLink, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  if (
    isDockyardCloud() ||
    (!isElectron && !isLoopbackHostname(location.hostname)) ||
    !environmentId ||
    linkState?.status !== "linked"
  ) {
    return null;
  }

  const account = linkState.account;
  const displayName = account?.displayName?.trim() || "";
  const login = account?.login?.trim().replace(/^@+/, "") || "";
  const primaryText = displayName || (login ? `@${login}` : gt`Dockyard 7`);
  const secondaryText = login
    ? gt`${{ login: `@${login}` }} · Dockyard 7`
    : gt`Dockyard 7 · Connected`;
  const groupLabel = login ? `@${login}` : gt`Dockyard 7`;
  const cloudOrigin = linkState.origin ?? DEFAULT_DOCKYARD_ORIGIN;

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
  canManageProjects,
}: {
  readonly open: boolean;
  readonly context: DockyardContext;
  readonly onClose: () => void;
  readonly syncing: boolean;
  readonly onSyncFromForge: () => Promise<void>;
  readonly canManageProjects: boolean;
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
  const [addingRepoName, setAddingRepoName] = useState<string | null>(null);
  const [addedRepoNames, setAddedRepoNames] = useState<ReadonlyArray<string>>([]);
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

  const existingProjectRepos = new Set<string>([
    ...context.projects
      .map((project) => project.repoFullName?.toLowerCase())
      .filter((name): name is string => Boolean(name)),
    ...addedRepoNames.map((name) => name.toLowerCase()),
  ]);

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

  const handleAddTeamRepo = async (repo: DockyardGitHubRepo) => {
    if (addingRepoName !== null) return;
    setAddingRepoName(repo.fullName);
    setDialogError(null);
    const result = await addDockyardProject({
      repoFullName: repo.fullName,
      ...(repo.defaultBranch ? { defaultBranch: repo.defaultBranch } : {}),
    });
    setAddingRepoName(null);
    if (!result.ok) {
      setDialogError(result.error);
      return;
    }
    setAddedRepoNames((prev) => (prev.includes(repo.fullName) ? prev : [...prev, repo.fullName]));
    toastManager.add({
      type: "success",
      title: gt`Added repository ${{ repo: repo.fullName }}`,
    });
    void refreshDockyardContextNow();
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
        if (!nextOpen && !syncing && addingRepoName === null) onClose();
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
                  Synced from <Var>{forgeName}</Var>. Teams scope workstreams, repositories, and
                  thread access.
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
                                      {detail.repos.map((repo) => {
                                        const isAdded = existingProjectRepos.has(
                                          repo.fullName.toLowerCase(),
                                        );
                                        const isAdding = addingRepoName === repo.fullName;
                                        return (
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
                                            {isAdded ? (
                                              <Badge variant="success" size="sm">
                                                <CheckIcon />
                                                <T>Added</T>
                                              </Badge>
                                            ) : canManageProjects ? (
                                              <Button
                                                size="micro"
                                                variant="outline"
                                                disabled={addingRepoName !== null}
                                                aria-busy={isAdding}
                                                onClick={() => void handleAddTeamRepo(repo)}
                                              >
                                                {isAdding ? <Spinner size="xs" /> : null}
                                                <T>Add repo</T>
                                              </Button>
                                            ) : null}
                                          </div>
                                        );
                                      })}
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
          <Button
            size="sm"
            variant="ghost"
            disabled={syncing || addingRepoName !== null}
            onClick={onClose}
          >
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DockyardOrgSwitcherConnected({ context }: { readonly context: DockyardContext }) {
  const gt = useGT();
  const primaryServerConfig = useAtomValue(primaryServerConfigAtom);
  const primaryEnvironmentId = primaryServerConfig?.environment.environmentId ?? null;
  const serverProviders = primaryServerConfig?.providers ?? null;
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const autoRefreshedAgyKeyRef = useRef<string | null>(null);
  const repoRequestSeqRef = useRef(0);

  const [activeDialog, setActiveDialog] = useState<ActiveDialog>(null);
  const [syncingOrg, setSyncingOrg] = useState(false);

  // Device pairing state
  const [pairingToken, setPairingToken] = useState<DockyardPairingToken | null>(null);
  const [copiedPairingField, setCopiedPairingField] = useState<"url" | "code" | null>(null);

  // Repository picker state
  const [repoInput, setRepoInput] = useState("");
  const [selectedRepoTeamSlug, setSelectedRepoTeamSlug] = useState<string | null>(null);
  const [githubRepos, setGithubRepos] = useState<ReadonlyArray<DockyardGitHubRepo>>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [pendingRepoName, setPendingRepoName] = useState<string | null>(null);

  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [providerDriver, setProviderDriver] = useState<"claudeAgent" | "codex" | "antigravity">(
    "claudeAgent",
  );

  const canManageProjects = hasDockyardOrgPermission(context.activeOrg, "projects:manage");
  const forgeName = context.forge.displayName;
  const sortedTeams = sortTeamsWithYoursFirst(context.teams);

  const loadRepos = (teamSlug: string | null) => {
    repoRequestSeqRef.current += 1;
    const seq = repoRequestSeqRef.current;
    setSelectedRepoTeamSlug(teamSlug);
    setLoadingRepos(true);
    setFormError(null);
    void listDockyardGitHubRepos(teamSlug ?? undefined).then((result) => {
      if (repoRequestSeqRef.current !== seq) return;
      setLoadingRepos(false);
      if (result.ok) {
        setGithubRepos(result.data.repos);
      } else {
        setFormError(result.error);
      }
    });
  };

  const openDialog = (next: ActiveDialog) => {
    setFormError(null);
    setBusy(false);
    setPendingRepoName(null);
    setActiveDialog(next);
    if (next === "add-repo") {
      setRepoInput("");
      loadRepos(null);
    }
    if (next === "providers") {
      void refreshDockyardContextNow();
    }
    if (next === "pair-device") {
      setPairingToken(null);
      setCopiedPairingField(null);
      setBusy(true);
      void createDockyardPairingToken(`Mobile / Remote · ${context.activeOrg.name}`).then(
        (result) => {
          setBusy(false);
          if (!result.ok) {
            setFormError(result.error);
            return;
          }
          setPairingToken(result.data);
        },
      );
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to global add-project bus event in Dockyard cloud mode
  useEffect(() => {
    const onOpenAddRepo = () => {
      repoRequestSeqRef.current += 1;
      const seq = repoRequestSeqRef.current;
      setFormError(null);
      setBusy(false);
      setPendingRepoName(null);
      setSelectedRepoTeamSlug(null);
      setActiveDialog("add-repo");
      setRepoInput("");
      setLoadingRepos(true);
      void listDockyardGitHubRepos().then((result) => {
        if (repoRequestSeqRef.current !== seq) return;
        setLoadingRepos(false);
        if (result.ok) {
          setGithubRepos(result.data.repos);
        } else {
          setFormError(result.error);
        }
      });
    };
    window.addEventListener(DOCKYARD_OPEN_ADD_REPO_EVENT, onOpenAddRepo);
    return () => {
      window.removeEventListener(DOCKYARD_OPEN_ADD_REPO_EVENT, onOpenAddRepo);
    };
  }, []);

  // AntigravityDriver skips spawning its ACP binary on routine probes; trigger one model refresh when Dockyard has a saved credential.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers a one-time server RPC to populate Antigravity models after credential sync
  useEffect(() => {
    if (!primaryEnvironmentId) return;
    const dockyardAgyConnected = context.providers.some(
      (p) => p.driver === "antigravity" && p.connected,
    );
    if (!dockyardAgyConnected) return;
    const serverAgy = serverProviders?.find((p) => p.driver === "antigravity");
    if (!serverAgy || serverAgy.models.length > 0) return;
    const key = `${primaryEnvironmentId}:${context.activeOrg.orgId}`;
    if (autoRefreshedAgyKeyRef.current === key) return;
    autoRefreshedAgyKeyRef.current = key;
    void refreshProviders({
      environmentId: primaryEnvironmentId,
      input: { instanceId: serverAgy.instanceId, refreshModels: true },
    });
  }, [
    context.activeOrg.orgId,
    context.providers,
    primaryEnvironmentId,
    refreshProviders,
    serverProviders,
  ]);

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
    await reloadDockyardWorkspace(result.data.redirectUrl);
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

  const handleGeneratePairingToken = async () => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    setCopiedPairingField(null);
    const result = await createDockyardPairingToken(`Mobile / Remote · ${context.activeOrg.name}`);
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    setPairingToken(result.data);
  };

  const pairingOrigin = typeof window !== "undefined" ? window.location.origin : "";
  const pairingDirectUrl =
    pairingToken && pairingOrigin
      ? setPairingTokenOnUrl(new URL(pairingOrigin), pairingToken.credential).toString()
      : "";
  const pairingAppLink = pairingDirectUrl ? buildPairingAppLink(pairingDirectUrl) : "";

  const handleCopyPairing = (field: "url" | "code", value: string) => {
    if (!value) return;
    void navigator.clipboard.writeText(value).then(() => {
      setCopiedPairingField(field);
    });
  };

  const handleAddRepo = async (repoFullName: string, defaultBranch?: string) => {
    const trimmed = repoFullName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setPendingRepoName(trimmed);
    setFormError(null);
    const result = await addDockyardProject({
      repoFullName: trimmed,
      ...(defaultBranch ? { defaultBranch } : {}),
    });
    setBusy(false);
    setPendingRepoName(null);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Added repository ${{ repo: trimmed }}`,
    });
    void refreshDockyardContextNow();
    setActiveDialog(null);
  };

  const userLabel = formatDockyardMemberLabel(context.user);
  const userHandle = context.user.login || context.user.githubLogin || context.user.username;
  const activeOrgRoleLabel = isOwnerOrAdminRole(context.activeOrg.role, context.activeOrg.isAdmin)
    ? gt`Owner`
    : gt`Member`;
  const orgWorkspaces = context.orgs.filter((org) => !org.isPersonal);
  const personalWorkspaces = context.orgs.filter((org) => org.isPersonal);
  const orderedOrgs = [...orgWorkspaces, ...personalWorkspaces];

  const repoQuery = repoInput.trim().toLowerCase();
  const filteredRepos = repoQuery
    ? githubRepos.filter(
        (repo) =>
          repo.fullName.toLowerCase().includes(repoQuery) ||
          (repo.description?.toLowerCase().includes(repoQuery) ?? false),
      )
    : githubRepos;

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
              <MenuItem onClick={() => openDialog("team")}>
                <UsersIcon />
                <T>Teams &amp; members</T>
              </MenuItem>
              {canManageProjects ? (
                <MenuItem onClick={() => openDialog("add-repo")}>
                  <FolderGit2Icon />
                  <T>Add repository</T>
                </MenuItem>
              ) : null}
              <MenuItem onClick={() => openDialog("providers")}>
                <KeyRoundIcon />
                <T>AI providers</T>
              </MenuItem>
              <MenuItem onClick={() => openDialog("pair-device")}>
                <SmartphoneIcon />
                <T>Pair mobile / remote device</T>
              </MenuItem>
              <MenuSeparator />
              <MenuItem onClick={() => void logoutDockyardSession()}>
                <LogOutIcon />
                <T>Sign out</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </SidebarMenuItem>
      </SidebarMenu>

      <OrgTeamsAndMembersDialog
        key={`${context.activeOrg.orgId}:${activeDialog === "team" ? "open" : "closed"}`}
        open={activeDialog === "team"}
        context={context}
        onClose={() => setActiveDialog(null)}
        syncing={syncingOrg}
        onSyncFromForge={handleSyncFromForge}
        canManageProjects={canManageProjects}
      />

      <Dialog
        open={activeDialog === "add-repo"}
        onOpenChange={(open) => {
          if (!open && !busy) setActiveDialog(null);
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>Add repository</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Connect a <Var>{forgeName}</Var> repository as a project in{" "}
                <Var>{context.activeOrg.name}</Var>.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <Input
                    autoFocus
                    aria-label={gt`Repository`}
                    placeholder={gt`Search repositories or enter owner/repo`}
                    value={repoInput}
                    onChange={(event) => setRepoInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && repoInput.includes("/")) {
                        void handleAddRepo(repoInput);
                      }
                    }}
                  />
                </div>
                <Button
                  size="sm"
                  disabled={busy || !repoInput.trim().includes("/")}
                  aria-busy={pendingRepoName !== null}
                  onClick={() => void handleAddRepo(repoInput)}
                >
                  {pendingRepoName !== null ? <Spinner /> : null}
                  {pendingRepoName !== null ? <T>Adding…</T> : <T>Add</T>}
                </Button>
              </div>

              {sortedTeams.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="xs-pill"
                    variant={selectedRepoTeamSlug === null ? "default" : "outline"}
                    onClick={() => loadRepos(null)}
                  >
                    <T>All org repos</T>
                  </Button>
                  {sortedTeams.map((team) => (
                    <Button
                      key={team.teamId}
                      size="xs-pill"
                      variant={selectedRepoTeamSlug === team.slug ? "default" : "outline"}
                      onClick={() => loadRepos(team.slug)}
                    >
                      @{team.slug}
                    </Button>
                  ))}
                </div>
              ) : null}

              {loadingRepos ? (
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Spinner size="xs" tone="muted" />
                  <T>
                    Loading <Var>{forgeName}</Var> repositories…
                  </T>
                </p>
              ) : filteredRepos.length > 0 ? (
                <div className="flex max-h-56 flex-col gap-1 overflow-y-auto rounded-md border border-border p-1">
                  {filteredRepos.slice(0, 40).map((repo) => {
                    const isAddingThisRepo = pendingRepoName === repo.fullName;
                    return (
                      <button
                        key={repo.fullName}
                        type="button"
                        disabled={busy}
                        aria-busy={isAddingThisRepo}
                        onClick={() => void handleAddRepo(repo.fullName, repo.defaultBranch)}
                        className={
                          isAddingThisRepo
                            ? "flex cursor-wait items-center justify-between rounded-sm bg-accent/70 px-2 py-1.5 text-left text-xs"
                            : "flex cursor-pointer items-center justify-between rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                        }
                      >
                        <div className="min-w-0">
                          <span className="block truncate font-medium text-foreground">
                            {repo.fullName}
                          </span>
                          {repo.description ? (
                            <span className="block truncate text-2xs text-muted-foreground">
                              {repo.description}
                            </span>
                          ) : null}
                        </div>
                        <span className="ml-2 flex shrink-0 items-center gap-1.5 text-muted-foreground">
                          {isAddingThisRepo ? (
                            <>
                              <Spinner size="xs" tone="muted" />
                              <T>Adding…</T>
                            </>
                          ) : (
                            repo.defaultBranch
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {repoQuery ? (
                    <T>
                      No matching repositories found. Enter <Var>{"owner/repo"}</Var> above to add
                      directly.
                    </T>
                  ) : (
                    <T>
                      No repositories found for this filter. Enter <Var>{"owner/repo"}</Var> above
                      to add directly.
                    </T>
                  )}
                </p>
              )}

              {formError ? (
                <p role="alert" className="text-xs text-destructive">
                  {formError}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setActiveDialog(null)}>
              <T>Close</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={activeDialog === "providers"}
        onOpenChange={(open) => {
          if (!open && !busy) setActiveDialog(null);
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>AI providers</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Credentials are encrypted per user and injected only per turn inside isolated
                Cloudflare Sandboxes.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant={providerDriver === "claudeAgent" ? "default" : "outline"}
                  onClick={() => {
                    setProviderDriver("claudeAgent");
                  }}
                >
                  {"Claude Code"}
                  {context.providers.some((p) => p.driver === "claudeAgent" && p.connected) ? (
                    <Badge variant="success" size="sm">
                      <T>Connected</T>
                    </Badge>
                  ) : null}
                </Button>
                <Button
                  size="sm"
                  variant={providerDriver === "codex" ? "default" : "outline"}
                  onClick={() => {
                    setProviderDriver("codex");
                  }}
                >
                  {"Codex"}
                  {context.providers.some((p) => p.driver === "codex" && p.connected) ? (
                    <Badge variant="success" size="sm">
                      <T>Connected</T>
                    </Badge>
                  ) : null}
                </Button>
                <Button
                  size="sm"
                  variant={providerDriver === "antigravity" ? "default" : "outline"}
                  onClick={() => {
                    setProviderDriver("antigravity");
                  }}
                >
                  {"Antigravity"}
                  {context.providers.some((p) => p.driver === "antigravity" && p.connected) ? (
                    <Badge variant="success" size="sm">
                      <T>Connected</T>
                    </Badge>
                  ) : null}
                </Button>
              </div>

              <DockyardProviderConnectPanel
                key={providerDriver}
                driver={providerDriver}
                connectedProvider={
                  context.providers.find((p) => p.driver === providerDriver) ?? null
                }
                onChanged={() => {
                  if (!primaryEnvironmentId) return;
                  void refreshProviders({
                    environmentId: primaryEnvironmentId,
                    input: {
                      instanceId: ProviderInstanceId.make(providerDriver),
                      refreshModels: true,
                      reloadSecrets: true,
                    },
                  });
                }}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setActiveDialog(null)}>
              <T>Close</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={activeDialog === "pair-device"}
        onOpenChange={(open) => {
          if (!open && !busy) setActiveDialog(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Pair mobile / remote device</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Scan this QR code in T3 Code Mobile (Add environment → Scan QR code) or paste the
                pairing link for <Var>{context.activeOrg.name}</Var>.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              {pairingToken && pairingAppLink ? (
                <>
                  <div className="flex justify-center rounded-lg border border-border bg-white p-3">
                    <QRCodeSvg
                      value={pairingAppLink}
                      size={184}
                      marginSize={2}
                      title={gt`Pairing QR code`}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      <T>Pairing URL</T>
                    </span>
                    <div className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <Input
                          readOnly
                          aria-label={gt`Pairing URL`}
                          value={pairingDirectUrl}
                          onFocus={(event) => event.currentTarget.select()}
                        />
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => handleCopyPairing("url", pairingDirectUrl)}
                      >
                        {copiedPairingField === "url" ? <CheckIcon /> : <CopyIcon />}
                        {copiedPairingField === "url"
                          ? gt`Copied`
                          : gt({ context: "verb, copy pairing link" })`Copy`}
                      </Button>
                    </div>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      <T>One-time code</T>
                    </span>
                    <div className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <Input
                          readOnly
                          aria-label={gt`One-time pairing code`}
                          value={pairingToken.credential}
                          onFocus={(event) => event.currentTarget.select()}
                        />
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => handleCopyPairing("code", pairingToken.credential)}
                      >
                        {copiedPairingField === "code" ? <CheckIcon /> : <CopyIcon />}
                        {copiedPairingField === "code"
                          ? gt`Copied`
                          : gt({ context: "verb, copy pairing code" })`Copy`}
                      </Button>
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Single-use code, valid for 15 minutes. Manage or revoke paired devices in
                      Settings → Sharing &amp; access.
                    </T>
                  </p>
                </>
              ) : busy ? (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner size="xs" tone="muted" />
                  <T>Generating one-time pairing code…</T>
                </p>
              ) : null}
              {formError ? (
                <p role="alert" className="text-xs text-destructive">
                  {formError}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setActiveDialog(null)}>
              <T>Close</T>
            </Button>
            <Button
              size="sm"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void handleGeneratePairingToken()}
            >
              {busy ? <Spinner /> : null}
              <T>Generate new code</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
