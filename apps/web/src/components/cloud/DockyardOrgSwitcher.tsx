import { ProviderInstanceId } from "@t3tools/contracts";
import { buildPairingAppLink, setPairingTokenOnUrl } from "@t3tools/shared/remote";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, Var } from "gt-react";
import {
  Building2Icon,
  CheckIcon,
  ChevronsUpDownIcon,
  CopyIcon,
  CpuIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  KeyRoundIcon,
  LogOutIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldIcon,
  SmartphoneIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { DOCKYARD_OPEN_ADD_REPO_EVENT } from "~/commandPaletteBus";
import { primaryServerConfigAtom, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  addDockyardProject,
  createDockyardOrg,
  createDockyardOrgInvitation,
  createDockyardPairingToken,
  deleteDockyardCurrentOrg,
  deleteDockyardOrgRole,
  getDockyardContextError,
  getDockyardContextSnapshot,
  hasDockyardOrgPermission,
  listDockyardGitHubRepos,
  listDockyardOrgInvitations,
  listDockyardOrgMembers,
  listDockyardOrgRoles,
  logoutDockyardSession,
  pollDockyardGitHubDeviceLogin,
  refreshDockyardContextNow,
  reloadDockyardWorkspace,
  removeDockyardOrgMember,
  revokeDockyardOrgInvitation,
  startDockyardGitHubDeviceLogin,
  subscribeDockyardContext,
  switchDockyardOrg,
  updateDockyardOrgMember,
  updateDockyardOrgSandbox,
  upsertDockyardOrgRole,
  type DockyardGitHubRepo,
  type DockyardOrgInvitation,
  type DockyardOrgMember,
  type DockyardOrgRolesList,
  type DockyardOrgSandboxBackend,
  type DockyardPairingToken,
} from "~/lib/dockyardApi";
import { DockyardProviderConnectPanel } from "./DockyardProviderConnectPanel";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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

type ActiveDialog =
  | "create-org"
  | "team"
  | "add-repo"
  | "providers"
  | "pair-device"
  | "sandbox"
  | null;

type TeamTab = "invitations" | "members" | "roles";

interface GitHubDevicePending {
  readonly stateId: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly intervalSeconds: number;
}

export function useDockyardContext() {
  return useSyncExternalStore(subscribeDockyardContext, getDockyardContextSnapshot, () => null);
}

function userInitials(displayName: string, userId: string): string {
  const source = (displayName || userId || "U").replace(/^@/, "").trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  const clean = source.startsWith("usr_") ? source.slice(4) : source;
  return clean.slice(0, 2).toUpperCase() || "U";
}

function shortSubLabel(sub: string | null): string {
  if (!sub) return "pending";
  const body = sub.startsWith("usr_") ? sub.slice(4) : sub;
  return `usr_${body.slice(0, 10)}`;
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
    if (!contextError) return null;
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

function DockyardOrgSwitcherConnected({
  context,
}: {
  readonly context: NonNullable<ReturnType<typeof useDockyardContext>>;
}) {
  const gt = useGT();
  const primaryServerConfig = useAtomValue(primaryServerConfigAtom);
  const primaryEnvironmentId = primaryServerConfig?.environment.environmentId ?? null;
  const serverProviders = primaryServerConfig?.providers ?? null;
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const autoRefreshedAgyKeyRef = useRef<string | null>(null);
  const [activeDialog, setActiveDialog] = useState<ActiveDialog>(null);
  const [orgName, setOrgName] = useState("");
  const [orgDomainsInput, setOrgDomainsInput] = useState("");
  const [orgAutoJoin, setOrgAutoJoin] = useState(false);

  // Team & RBAC management dialog state (backed by Bouncer Organizations REST API)
  const [teamTab, setTeamTab] = useState<TeamTab>("invitations");
  const [teamLoading, setTeamLoading] = useState(false);
  const [members, setMembers] = useState<ReadonlyArray<DockyardOrgMember>>(context.members ?? []);
  const [rolesData, setRolesData] = useState<DockyardOrgRolesList | null>(context.roles ?? null);
  const [invitations, setInvitations] = useState<ReadonlyArray<DockyardOrgInvitation>>(
    context.invitations ?? [],
  );
  const [inviteEmailInput, setInviteEmailInput] = useState("");
  const [inviteRoleSlug, setInviteRoleSlug] = useState("member");
  const [latestInviteUrl, setLatestInviteUrl] = useState<string | null>(null);
  const [copiedInviteUrl, setCopiedInviteUrl] = useState(false);
  const [newRoleSlug, setNewRoleSlug] = useState("");
  const [newRoleName, setNewRoleName] = useState("");
  const [newRolePerms, setNewRolePerms] = useState<ReadonlyArray<string>>(["threads:read"]);

  // Device pairing state
  const [pairingToken, setPairingToken] = useState<DockyardPairingToken | null>(null);
  const [copiedPairingField, setCopiedPairingField] = useState<"url" | "code" | null>(null);

  // GitHub repo picker + optional GitHub connect state
  const [repoInput, setRepoInput] = useState("");
  const [githubRepos, setGithubRepos] = useState<ReadonlyArray<DockyardGitHubRepo>>([]);
  const [githubConnected, setGithubConnected] = useState(Boolean(context.user.githubConnected));
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [githubDevicePending, setGithubDevicePending] = useState<GitHubDevicePending | null>(null);
  const [copiedGhCode, setCopiedGhCode] = useState(false);
  const [pendingRepoName, setPendingRepoName] = useState<string | null>(null);

  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null);
  const [confirmDeleteOrg, setConfirmDeleteOrg] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [avatarFailedFor, setAvatarFailedFor] = useState<string | null>(null);
  const [providerDriver, setProviderDriver] = useState<"claudeAgent" | "codex" | "antigravity">(
    "claudeAgent",
  );
  const [selectedSandboxBackend, setSelectedSandboxBackend] = useState<DockyardOrgSandboxBackend>(
    context.sandbox?.backend ?? "durable-pi",
  );

  const canManageOrg = hasDockyardOrgPermission(context.activeOrg, "org:manage");
  const canManageMembers = hasDockyardOrgPermission(context.activeOrg, "org:members:manage");
  const canManageRoles = hasDockyardOrgPermission(context.activeOrg, "org:roles:manage");
  const canManageProjects = hasDockyardOrgPermission(context.activeOrg, "projects:manage");

  const loadTeamData = async () => {
    setTeamLoading(true);
    const [membersRes, rolesRes, invitationsRes] = await Promise.all([
      listDockyardOrgMembers(),
      listDockyardOrgRoles(),
      canManageMembers ? listDockyardOrgInvitations() : Promise.resolve(null),
    ]);
    setTeamLoading(false);
    if (membersRes.ok) setMembers(membersRes.data.members);
    if (rolesRes.ok) setRolesData(rolesRes.data);
    if (invitationsRes?.ok) setInvitations(invitationsRes.data.invitations);
  };

  const openDialog = (next: ActiveDialog) => {
    setFormError(null);
    setBusy(false);
    setConfirmDeleteOrg(false);
    setPendingRepoName(null);
    setCopiedInviteUrl(false);
    setLatestInviteUrl(null);
    setGithubDevicePending(null);
    setActiveDialog(next);
    if (next === "add-repo") {
      setRepoInput("");
      setLoadingRepos(true);
      void listDockyardGitHubRepos().then((result) => {
        setLoadingRepos(false);
        if (result.ok) {
          setGithubRepos(result.data.repos);
          setGithubConnected(result.data.connected);
        }
      });
    }
    if (next === "team") {
      setTeamTab(canManageMembers ? "invitations" : "members");
      setInviteEmailInput("");
      setInviteRoleSlug(rolesData?.default_role ?? "member");
      void loadTeamData();
    }
    if (next === "providers") {
      void refreshDockyardContextNow();
    }
    if (next === "sandbox") {
      setSelectedSandboxBackend(context.sandbox?.backend ?? "durable-pi");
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
      setFormError(null);
      setBusy(false);
      setPendingRepoName(null);
      setGithubDevicePending(null);
      setActiveDialog("add-repo");
      setRepoInput("");
      setLoadingRepos(true);
      void listDockyardGitHubRepos().then((result) => {
        setLoadingRepos(false);
        if (result.ok) {
          setGithubRepos(result.data.repos);
          setGithubConnected(result.data.connected);
        }
      });
    };
    window.addEventListener(DOCKYARD_OPEN_ADD_REPO_EVENT, onOpenAddRepo);
    return () => {
      window.removeEventListener(DOCKYARD_OPEN_ADD_REPO_EVENT, onOpenAddRepo);
    };
  }, []);

  // Poll optional GitHub Device Flow while connecting GitHub inside the Add Repo dialog
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls GitHub OAuth device flow until approved or dialog closes
  useEffect(() => {
    if (!githubDevicePending || activeDialog !== "add-repo") return;
    let cancelled = false;
    let intervalMs = Math.max(4, githubDevicePending.intervalSeconds) * 1000;
    let timer: number | null = null;
    const poll = () => {
      void pollDockyardGitHubDeviceLogin(githubDevicePending.stateId).then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          setFormError(res.error);
          setGithubDevicePending(null);
          return;
        }
        if (res.data.status === "connected") {
          setGithubDevicePending(null);
          setGithubConnected(true);
          toastManager.add({
            type: "success",
            title: gt`Connected GitHub as @${{ login: res.data.githubLogin }}`,
          });
          void refreshDockyardContextNow();
          setLoadingRepos(true);
          void listDockyardGitHubRepos().then((repoRes) => {
            setLoadingRepos(false);
            if (repoRes.ok) {
              setGithubRepos(repoRes.data.repos);
              setGithubConnected(repoRes.data.connected);
            }
          });
          return;
        }
        if (res.data.status === "expired") {
          setGithubDevicePending(null);
          setFormError(res.data.error ?? gt`GitHub device code expired. Please try again.`);
          return;
        }
        if (res.data.slowDown) intervalMs += 5000;
        timer = window.setTimeout(poll, intervalMs);
      });
    };
    timer = window.setTimeout(poll, intervalMs);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [activeDialog, githubDevicePending, gt]);

  // AntigravityDriver skips spawning its ACP binary on routine probes; trigger one model refresh when Dockyard has a saved credential.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers a one-time server RPC to populate Antigravity models after credential sync
  useEffect(() => {
    if (!primaryEnvironmentId || !context) return;
    const dockyardAgyConnected =
      context.providers?.some((p) => p.driver === "antigravity" && p.connected) === true;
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
  }, [context, primaryEnvironmentId, refreshProviders, serverProviders]);

  const ORG_DNS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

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

  const handleCreateOrg = async () => {
    const trimmed = orgName.trim().toLowerCase();
    if (!trimmed || busy) return;
    if (!ORG_DNS_NAME_RE.test(trimmed) || trimmed.includes("--") || trimmed.startsWith("xn--")) {
      setFormError(
        gt`Use lowercase letters, numbers, and single hyphens only (DNS-safe subdomain name).`,
      );
      return;
    }
    const domains = orgDomainsInput
      .split(/[,\s]+/)
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    setBusy(true);
    setFormError(null);
    const result = await createDockyardOrg(trimmed, {
      ...(domains.length > 0 ? { domains } : {}),
      ...(orgAutoJoin ? { autoJoinDomains: true } : {}),
    });
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    await reloadDockyardWorkspace(result.data.redirectUrl);
  };

  const handleDeleteCurrentOrg = async () => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    const result = await deleteDockyardCurrentOrg();
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    await reloadDockyardWorkspace(result.data.redirectUrl);
  };

  const handleSendInvitation = async () => {
    const email = inviteEmailInput.trim();
    if (!email || busy) return;
    setBusy(true);
    setFormError(null);
    setCopiedInviteUrl(false);
    const result = await createDockyardOrgInvitation({
      email,
      roleSlugs: [inviteRoleSlug || "member"],
      sendEmail: true,
    });
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    setInviteEmailInput("");
    setLatestInviteUrl(result.data.invitation.accept_invitation_url ?? null);
    toastManager.add({
      type: "success",
      title: gt`Invitation sent via Bouncer`,
    });
    await loadTeamData();
  };

  const handleRevokeInvitation = async (invitationId: string) => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    const result = await revokeDockyardOrgInvitation(invitationId);
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    await loadTeamData();
  };

  const handleUpdateMemberRole = async (member: DockyardOrgMember, nextRole: string) => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    const result = await updateDockyardOrgMember(member.id, { roleSlugs: [nextRole] });
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    await loadTeamData();
  };

  const handleToggleMemberStatus = async (member: DockyardOrgMember) => {
    if (busy) return;
    const nextStatus = member.status === "active" ? "inactive" : "active";
    setBusy(true);
    setFormError(null);
    const result = await updateDockyardOrgMember(member.id, { status: nextStatus });
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    await loadTeamData();
  };

  const handleRemoveMember = async (member: DockyardOrgMember) => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    const result = await removeDockyardOrgMember(member.id, member.user_sub);
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    await loadTeamData();
  };

  const handleSaveCustomRole = async () => {
    const slug = newRoleSlug.trim().toLowerCase();
    if (!slug || busy) return;
    setBusy(true);
    setFormError(null);
    const result = await upsertDockyardOrgRole({
      slug,
      ...(newRoleName.trim() ? { name: newRoleName.trim() } : {}),
      permissions: newRolePerms,
    });
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    setNewRoleSlug("");
    setNewRoleName("");
    setNewRolePerms(["threads:read"]);
    toastManager.add({
      type: "success",
      title: gt`Saved role ${{ role: result.data.role.slug }}`,
    });
    await loadTeamData();
  };

  const handleDeleteCustomRole = async (slug: string) => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    const result = await deleteDockyardOrgRole(slug);
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    await loadTeamData();
  };

  const handleStartGitHubConnect = async () => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    const res = await startDockyardGitHubDeviceLogin();
    setBusy(false);
    if (!res.ok) {
      setFormError(res.error);
      return;
    }
    setGithubDevicePending(res.data);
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
    setActiveDialog(null);
  };

  const initials = userInitials(context.user.displayName, context.user.userId);
  const avatarUrl = context.user.avatarUrl;
  const showAvatarImage = Boolean(avatarUrl) && avatarFailedFor !== avatarUrl;
  const userLabel =
    context.user.displayName ||
    (context.user.githubLogin
      ? `@${context.user.githubLogin}`
      : shortSubLabel(context.user.userId));
  const availablePermissions = context.availablePermissions ?? [
    "org:manage",
    "org:members:manage",
    "org:roles:manage",
    "projects:manage",
    "threads:read",
    "threads:share",
    "threads:write",
  ];
  const assignableRoles = rolesData?.roles ?? [];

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
              {showAvatarImage && avatarUrl ? (
                <img
                  src={avatarUrl}
                  alt={userLabel}
                  onError={() => setAvatarFailedFor(avatarUrl)}
                  className="size-7 shrink-0 rounded-full object-cover"
                />
              ) : (
                <span
                  aria-hidden="true"
                  className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-foreground"
                >
                  {initials}
                </span>
              )}
              <div className="grid min-w-0 flex-1 text-left leading-tight">
                <span className="truncate text-xs font-medium text-foreground">{userLabel}</span>
                <span className="truncate text-2xs text-muted-foreground">
                  {context.activeOrg.name} · {context.activeOrg.role}
                </span>
              </div>
              <ChevronsUpDownIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
            </MenuTrigger>
            <MenuPopup align="start" side="top">
              <MenuGroup>
                <MenuGroupLabel>
                  <T>
                    Signed in via Bouncer (<Var>{shortSubLabel(context.user.userId)}</Var>)
                  </T>
                </MenuGroupLabel>
                {context.orgs.map((org) => (
                  <MenuItem key={org.orgId} onClick={() => void handleSwitchOrg(org.orgId)}>
                    <Building2Icon />
                    <span className="flex-1 truncate">{org.name}</span>
                    <span className="text-2xs text-muted-foreground">{org.role}</span>
                    {org.orgId === context.activeOrg.orgId ? <CheckIcon /> : null}
                  </MenuItem>
                ))}
              </MenuGroup>
              <MenuSeparator />
              <MenuItem onClick={() => openDialog("providers")}>
                <KeyRoundIcon />
                <T>Connect agents</T>
              </MenuItem>
              <MenuItem onClick={() => openDialog("pair-device")}>
                <SmartphoneIcon />
                <T>Pair mobile / desktop</T>
              </MenuItem>
              {canManageProjects ? (
                <MenuItem onClick={() => openDialog("add-repo")}>
                  <FolderGit2Icon />
                  <T>Add GitHub repository</T>
                </MenuItem>
              ) : null}
              <MenuItem onClick={() => openDialog("create-org")}>
                <PlusIcon />
                <T>Create organization</T>
              </MenuItem>
              <MenuItem onClick={() => openDialog("team")}>
                <UsersIcon />
                <T>Team, roles &amp; invites</T>
              </MenuItem>
              {canManageOrg ? (
                <MenuItem onClick={() => openDialog("sandbox")}>
                  <CpuIcon />
                  <T>Sandbox compute</T>
                </MenuItem>
              ) : null}
              <MenuSeparator />
              <MenuItem onClick={() => void logoutDockyardSession()}>
                <LogOutIcon />
                <T>Sign out</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </SidebarMenuItem>
      </SidebarMenu>

      <Dialog
        open={activeDialog === "create-org"}
        onOpenChange={(open) => {
          if (!open && !busy) setActiveDialog(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Create organization</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Share repositories and read-only threads with teammates in a shared organization.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Input
                  autoFocus
                  aria-label={gt`Organization name`}
                  placeholder={gt`e.g. semistrict`}
                  value={orgName}
                  onChange={(event) => setOrgName(event.target.value.toLowerCase())}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleCreateOrg();
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  <T>
                    Lowercase letters, numbers, and hyphens only. Each organization runs on its own
                    subdomain.
                  </T>
                </p>
              </div>
              <div className="flex flex-col gap-1.5">
                <Input
                  aria-label={gt`Verified email domains (optional)`}
                  placeholder={gt`Optional auto-join domains, e.g. acme.com`}
                  value={orgDomainsInput}
                  onChange={(event) => setOrgDomainsInput(event.target.value)}
                />
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Checkbox
                    checked={orgAutoJoin}
                    onCheckedChange={(checked) => setOrgAutoJoin(Boolean(checked))}
                  />
                  <T>Auto-join teammates signing in with matching email domains</T>
                </label>
              </div>
              {formError ? (
                <p role="alert" className="text-xs text-destructive">
                  {formError}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setActiveDialog(null)}>
              <T>Cancel</T>
            </Button>
            <Button
              size="sm"
              disabled={busy || orgName.trim().length === 0}
              aria-busy={busy}
              onClick={() => void handleCreateOrg()}
            >
              {busy ? <Spinner /> : null}
              {busy ? <T>Creating…</T> : <T>Create</T>}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={activeDialog === "team"}
        onOpenChange={(open) => {
          if (!open && !busy) setActiveDialog(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              <T>
                Team, roles &amp; invites · <Var>{context.activeOrg.name}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Managed via Bouncer with pairwise user IDs and role-based permissions. Raw emails
                are never stored by Dockyard 7.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {canManageMembers ? (
                  <Button
                    size="xs"
                    variant={teamTab === "invitations" ? "default" : "outline"}
                    onClick={() => setTeamTab("invitations")}
                  >
                    <T>Invitations</T>
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant={teamTab === "members" ? "default" : "outline"}
                  onClick={() => setTeamTab("members")}
                >
                  <T>Members</T>
                </Button>
                <Button
                  size="xs"
                  variant={teamTab === "roles" ? "default" : "outline"}
                  onClick={() => setTeamTab("roles")}
                >
                  <ShieldIcon />
                  <T>Roles</T>
                </Button>
              </div>

              {teamLoading ? (
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Spinner size="xs" tone="muted" />
                  <T>Loading organization directory from Bouncer…</T>
                </p>
              ) : null}

              {teamTab === "invitations" && canManageMembers ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className="min-w-48 flex-1"
                      type="email"
                      aria-label={gt`Teammate email address`}
                      placeholder={gt`teammate@company.com`}
                      value={inviteEmailInput}
                      onChange={(event) => setInviteEmailInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void handleSendInvitation();
                      }}
                    />
                    <select
                      aria-label={gt`Invitation role`}
                      value={inviteRoleSlug}
                      onChange={(event) => setInviteRoleSlug(event.target.value)}
                      className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                    >
                      {(assignableRoles.length > 0
                        ? assignableRoles
                        : [
                            { slug: "member", name: "Member" },
                            { slug: "developer", name: "Developer" },
                            { slug: "admin", name: "Admin" },
                            { slug: "viewer", name: "Viewer" },
                          ]
                      ).map((r) => (
                        <option key={r.slug} value={r.slug}>
                          {r.slug}
                        </option>
                      ))}
                    </select>
                    <Button
                      size="sm"
                      disabled={busy || inviteEmailInput.trim().length === 0}
                      aria-busy={busy}
                      onClick={() => void handleSendInvitation()}
                    >
                      {busy ? <Spinner /> : null}
                      <T>Send invite</T>
                    </Button>
                  </div>

                  {latestInviteUrl ? (
                    <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/30 p-2.5">
                      <span className="text-xs font-medium text-foreground">
                        <T>Direct Bouncer invite link (also emailed)</T>
                      </span>
                      <div className="flex items-center gap-2">
                        <Input
                          readOnly
                          aria-label={gt`Bouncer invitation URL`}
                          value={latestInviteUrl}
                          onFocus={(event) => event.currentTarget.select()}
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            void navigator.clipboard.writeText(latestInviteUrl).then(() => {
                              setCopiedInviteUrl(true);
                            });
                          }}
                        >
                          {copiedInviteUrl ? <CheckIcon /> : <CopyIcon />}
                          {copiedInviteUrl ? gt`Copied` : gt`Copy`}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  <div className="flex max-h-52 flex-col gap-1.5 overflow-y-auto">
                    {invitations.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        <T>No invitations sent yet.</T>
                      </p>
                    ) : (
                      invitations.map((inv) => (
                        <div
                          key={inv.id}
                          className="flex items-center justify-between gap-2 rounded-sm border border-border px-2.5 py-1.5 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate font-mono text-foreground">
                              {inv.invited_hint}
                            </span>
                            <Badge variant="secondary" size="sm">
                              {inv.role_slugs.join(", ") || inv.role_slug}
                            </Badge>
                            <Badge
                              variant={inv.state === "pending" ? "outline" : "secondary"}
                              size="sm"
                            >
                              {inv.state}
                            </Badge>
                          </div>
                          {inv.state === "pending" ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => void handleRevokeInvitation(inv.id)}
                            >
                              <Trash2Icon />
                              <T>Revoke</T>
                            </Button>
                          ) : null}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ) : null}

              {teamTab === "members" ? (
                <div className="flex max-h-64 flex-col gap-1.5 overflow-y-auto">
                  {members.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      <T>No members found.</T>
                    </p>
                  ) : (
                    members.map((member) => {
                      const isSelf = member.user_sub === context.user.userId;
                      return (
                        <div
                          key={member.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border px-2.5 py-2 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate font-mono text-foreground">
                              {shortSubLabel(member.user_sub)}
                            </span>
                            {isSelf ? (
                              <Badge variant="secondary" size="sm">
                                <T>You</T>
                              </Badge>
                            ) : null}
                            <Badge
                              variant={member.status === "active" ? "success" : "secondary"}
                              size="sm"
                            >
                              {member.status}
                            </Badge>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {canManageMembers && !isSelf ? (
                              <>
                                <select
                                  aria-label={gt`Member role`}
                                  value={member.role.slug}
                                  disabled={busy}
                                  onChange={(event) =>
                                    void handleUpdateMemberRole(member, event.target.value)
                                  }
                                  className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                                >
                                  {(assignableRoles.length > 0
                                    ? assignableRoles
                                    : [{ slug: member.role.slug, name: member.role.slug }]
                                  ).map((r) => (
                                    <option key={r.slug} value={r.slug}>
                                      {r.slug}
                                    </option>
                                  ))}
                                </select>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={busy}
                                  onClick={() => void handleToggleMemberStatus(member)}
                                >
                                  {member.status === "active" ? gt`Deactivate` : gt`Activate`}
                                </Button>
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  disabled={busy}
                                  onClick={() => void handleRemoveMember(member)}
                                  aria-label={gt`Remove member`}
                                >
                                  <Trash2Icon />
                                </Button>
                              </>
                            ) : (
                              <Badge variant="outline" size="sm">
                                {member.roles.map((r) => r.slug).join(", ") || member.role.slug}
                              </Badge>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              ) : null}

              {teamTab === "roles" ? (
                <div className="flex flex-col gap-3">
                  <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
                    {assignableRoles.map((role) => (
                      <div
                        key={role.slug}
                        className="flex items-start justify-between gap-2 rounded-sm border border-border px-2.5 py-2 text-xs"
                      >
                        <div className="flex min-w-0 flex-col gap-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-medium text-foreground">
                              {role.slug}
                            </span>
                            <Badge variant="secondary" size="sm">
                              {role.type}
                            </Badge>
                            {role.is_default ? (
                              <Badge variant="outline" size="sm">
                                <T>default</T>
                              </Badge>
                            ) : null}
                          </div>
                          <span className="text-2xs text-muted-foreground">
                            {role.permissions.length > 0
                              ? role.permissions.join(", ")
                              : gt`No permissions`}
                          </span>
                        </div>
                        {canManageRoles && role.type === "organization" ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => void handleDeleteCustomRole(role.slug)}
                            aria-label={gt`Delete custom role`}
                          >
                            <Trash2Icon />
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>

                  {canManageRoles ? (
                    <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-2.5">
                      <span className="text-xs font-medium text-foreground">
                        <T>Create or update custom org role (org-*)</T>
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          className="min-w-36 flex-1"
                          aria-label={gt`Custom role slug`}
                          placeholder={gt`org-reviewer`}
                          value={newRoleSlug}
                          onChange={(event) => setNewRoleSlug(event.target.value.toLowerCase())}
                        />
                        <Input
                          className="min-w-36 flex-1"
                          aria-label={gt`Custom role display name`}
                          placeholder={gt`Reviewer (optional)`}
                          value={newRoleName}
                          onChange={(event) => setNewRoleName(event.target.value)}
                        />
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {availablePermissions.map((perm) => {
                          const checked = newRolePerms.includes(perm);
                          return (
                            <label
                              key={perm}
                              className="flex items-center gap-1.5 text-2xs text-foreground"
                            >
                              <Checkbox
                                checked={checked}
                                onCheckedChange={(next) => {
                                  if (next) {
                                    setNewRolePerms([...new Set([...newRolePerms, perm])]);
                                  } else {
                                    setNewRolePerms(newRolePerms.filter((p) => p !== perm));
                                  }
                                }}
                              />
                              <span className="font-mono">{perm}</span>
                            </label>
                          );
                        })}
                      </div>
                      <div className="flex justify-end">
                        <Button
                          size="xs"
                          disabled={busy || newRoleSlug.trim().length === 0}
                          onClick={() => void handleSaveCustomRole()}
                        >
                          <T>Save custom role</T>
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {formError ? (
                <p role="alert" className="text-xs text-destructive">
                  {formError}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter className="justify-between">
            {canManageOrg ? (
              confirmDeleteOrg ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy}
                    aria-busy={busy}
                    onClick={() => void handleDeleteCurrentOrg()}
                  >
                    {busy ? <Spinner /> : <Trash2Icon />}
                    <T>
                      Confirm delete <Var>{context.activeOrg.slug}</Var>
                    </T>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setConfirmDeleteOrg(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={busy}
                  onClick={() => setConfirmDeleteOrg(true)}
                >
                  <Trash2Icon />
                  <T>Delete organization</T>
                </Button>
              )
            ) : (
              <span />
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setActiveDialog(null)}>
              <T>Close</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={activeDialog === "add-repo"}
        onOpenChange={(open) => {
          if (!open && !busy) setActiveDialog(null);
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>Add GitHub repository</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Connect a GitHub repository as a project in <Var>{context.activeOrg.name}</Var>.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <Input
                  autoFocus
                  aria-label={gt`GitHub repository`}
                  placeholder={gt`owner/repo`}
                  value={repoInput}
                  onChange={(event) => setRepoInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleAddRepo(repoInput);
                  }}
                />
                <Button
                  size="sm"
                  disabled={busy || repoInput.trim().length === 0}
                  aria-busy={pendingRepoName !== null}
                  onClick={() => void handleAddRepo(repoInput)}
                >
                  {pendingRepoName !== null ? <Spinner /> : null}
                  {pendingRepoName !== null ? <T>Adding…</T> : <T>Add</T>}
                </Button>
              </div>
              {loadingRepos ? (
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Spinner size="xs" tone="muted" />
                  <T>Loading GitHub repositories…</T>
                </p>
              ) : githubConnected && githubRepos.length > 0 ? (
                <div className="flex max-h-56 flex-col gap-1 overflow-y-auto rounded-md border border-border p-1">
                  {githubRepos.slice(0, 30).map((repo) => {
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
                            : "flex items-center justify-between rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                        }
                      >
                        <span className="truncate font-medium text-foreground">
                          {repo.fullName}
                        </span>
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
              ) : !githubConnected ? (
                <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-3 text-xs">
                  <p className="text-muted-foreground">
                    <T>Connect GitHub to browse your repositories and authorize git push/pull.</T>
                  </p>
                  {githubDevicePending ? (
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2 rounded-sm border border-border bg-background px-3 py-2">
                        <code className="font-mono text-sm font-bold tracking-widest text-foreground">
                          {githubDevicePending.userCode}
                        </code>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            void navigator.clipboard
                              .writeText(githubDevicePending.userCode)
                              .then(() => setCopiedGhCode(true));
                          }}
                        >
                          {copiedGhCode ? <CheckIcon /> : <CopyIcon />}
                          {copiedGhCode ? gt`Copied` : gt`Copy`}
                        </Button>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          size="xs"
                          onClick={() => {
                            void navigator.clipboard
                              .writeText(githubDevicePending.userCode)
                              .catch(() => {});
                            window.open(
                              githubDevicePending.verificationUri,
                              "_blank",
                              "noopener,noreferrer",
                            );
                          }}
                        >
                          <ExternalLinkIcon />
                          <T>Open GitHub Verification</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setGithubDevicePending(null)}
                        >
                          <T>Cancel</T>
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void handleStartGitHubConnect()}
                      >
                        <ExternalLinkIcon />
                        <T>Connect GitHub account</T>
                      </Button>
                    </div>
                  )}
                </div>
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
              <T>Connect Claude Code &amp; Codex</T>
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
                  {context.providers?.some((p) => p.driver === "claudeAgent" && p.connected) ? (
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
                  {context.providers?.some((p) => p.driver === "codex" && p.connected) ? (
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
                  {context.providers?.some((p) => p.driver === "antigravity" && p.connected) ? (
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
                  context.providers?.find((p) => p.driver === providerDriver) ?? null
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
              <T>Pair mobile or desktop</T>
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
                      <Input
                        readOnly
                        aria-label={gt`Pairing URL`}
                        value={pairingDirectUrl}
                        onFocus={(event) => event.currentTarget.select()}
                      />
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
                      <Input
                        readOnly
                        aria-label={gt`One-time pairing code`}
                        value={pairingToken.credential}
                        onFocus={(event) => event.currentTarget.select()}
                      />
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
              <T>New code</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={activeDialog === "sandbox"}
        onOpenChange={(open) => {
          if (!open && !busy) setActiveDialog(null);
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>
                Sandbox compute · <Var>{context.activeOrg.name}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>Choose where new threads execute shell commands and persist workspace files.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              {(
                [
                  {
                    id: "browser-unkernel",
                    title: gt`Browser (unkernel + cladefs)`,
                    desc: gt`Runs a full Linux VM in your browser tab with OPFS + R2 cladefs extent sync, Wisp networking, and zero-secret gh/git.`,
                  },
                  {
                    id: "durable-pi",
                    title: gt`Durable Pi (Edge DO + Container)`,
                    desc: gt`Instant Cloudflare Durable Object shell with on-demand Linux container escalation.`,
                  },
                  {
                    id: "cloudflare",
                    title: gt`Cloudflare Container VM`,
                    desc: gt`Dedicated per-thread Cloudflare Container running the T3 Code server.`,
                  },
                  {
                    id: "hotbed",
                    title: gt`Hotbed Cluster`,
                    desc: gt`Firecracker / HVF microVMs on a configured Hotbed cluster.`,
                  },
                ] as const
              ).map((option) => {
                const active = selectedSandboxBackend === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    onClick={() => setSelectedSandboxBackend(option.id)}
                    className={`flex flex-col items-start gap-0.5 rounded-md border px-3 py-2 text-left transition-colors ${
                      active ? "border-primary bg-primary/10" : "border-border hover:bg-muted/40"
                    }`}
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">{option.title}</span>
                      {active ? <CheckIcon className="size-3.5 text-primary" /> : null}
                    </div>
                    <span className="text-2xs text-muted-foreground">{option.desc}</span>
                  </button>
                );
              })}
              {formError ? (
                <p role="alert" className="text-xs text-destructive">
                  {formError}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setActiveDialog(null)}>
              <T>Cancel</T>
            </Button>
            <Button
              size="sm"
              disabled={busy}
              aria-busy={busy}
              onClick={() => {
                void (async () => {
                  setBusy(true);
                  setFormError(null);
                  const res = await updateDockyardOrgSandbox({ backend: selectedSandboxBackend });
                  setBusy(false);
                  if (!res.ok) {
                    setFormError(res.error);
                    return;
                  }
                  await refreshDockyardContextNow();
                  toastManager.add({
                    type: "success",
                    title: gt`Sandbox backend updated`,
                  });
                  setActiveDialog(null);
                })();
              }}
            >
              {busy ? <Spinner /> : null}
              <T>Save</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
