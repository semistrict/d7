import { ProviderInstanceId } from "@t3tools/contracts";
import { buildPairingAppLink, setPairingTokenOnUrl } from "@t3tools/shared/remote";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, Var } from "gt-react";
import {
  Building2Icon,
  CheckIcon,
  ChevronsUpDownIcon,
  CopyIcon,
  FolderGit2Icon,
  KeyRoundIcon,
  LogOutIcon,
  PlusIcon,
  RefreshCwIcon,
  SmartphoneIcon,
  TicketIcon,
  UserPlusIcon,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { DOCKYARD_OPEN_ADD_REPO_EVENT } from "~/commandPaletteBus";
import { primaryServerConfigAtom, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  addDockyardProject,
  createDockyardOrg,
  createDockyardOrgInvite,
  createDockyardPairingToken,
  getDockyardContextError,
  getDockyardContextSnapshot,
  joinDockyardOrg,
  listDockyardGitHubRepos,
  logoutDockyardSession,
  refreshDockyardContextNow,
  reloadDockyardWorkspace,
  subscribeDockyardContext,
  switchDockyardOrg,
  type DockyardGitHubRepo,
  type DockyardPairingToken,
} from "~/lib/dockyardApi";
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

type ActiveDialog =
  | "create-org"
  | "join-org"
  | "invite"
  | "add-repo"
  | "providers"
  | "pair-device"
  | null;

export function useDockyardContext() {
  return useSyncExternalStore(subscribeDockyardContext, getDockyardContextSnapshot, () => null);
}

function userInitials(displayName: string, githubLogin: string): string {
  const source = (displayName || githubLogin || "U").trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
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
                <span className="truncate text-xs font-medium text-foreground">{gt("Retry")}</span>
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
  const [inviteCodeInput, setInviteCodeInput] = useState("");
  const [generatedInvite, setGeneratedInvite] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [pairingToken, setPairingToken] = useState<DockyardPairingToken | null>(null);
  const [copiedPairingField, setCopiedPairingField] = useState<"url" | "code" | null>(null);
  const [repoInput, setRepoInput] = useState("");
  const [githubRepos, setGithubRepos] = useState<ReadonlyArray<DockyardGitHubRepo>>([]);
  const [githubConnected, setGithubConnected] = useState(false);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [pendingRepoName, setPendingRepoName] = useState<string | null>(null);
  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [avatarFailedFor, setAvatarFailedFor] = useState<string | null>(null);
  const [providerDriver, setProviderDriver] = useState<"claudeAgent" | "codex" | "antigravity">(
    "claudeAgent",
  );

  const openDialog = (next: ActiveDialog) => {
    setFormError(null);
    setBusy(false);
    setPendingRepoName(null);
    setCopiedInvite(false);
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
    if (next === "invite") {
      setGeneratedInvite(null);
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
      setFormError(null);
      setBusy(false);
      setPendingRepoName(null);
      setCopiedInvite(false);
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
        title: gt("Could not switch organization"),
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
        gt("Use lowercase letters, numbers, and single hyphens only (DNS-safe subdomain name)."),
      );
      return;
    }
    setBusy(true);
    setFormError(null);
    const result = await createDockyardOrg(trimmed);
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    await reloadDockyardWorkspace(result.data.redirectUrl);
  };

  const handleJoinOrg = async () => {
    const trimmed = inviteCodeInput.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setFormError(null);
    const result = await joinDockyardOrg(trimmed);
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    await reloadDockyardWorkspace(result.data.redirectUrl);
  };

  const handleGenerateInvite = async () => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    const result = await createDockyardOrgInvite("member");
    setBusy(false);
    if (!result.ok) {
      setFormError(result.error);
      return;
    }
    setGeneratedInvite(result.data.code);
  };

  const handleCopyInvite = () => {
    if (!generatedInvite) return;
    void navigator.clipboard.writeText(generatedInvite).then(() => {
      setCopiedInvite(true);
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
      title: gt("Added repository {repo}", { repo: trimmed }),
    });
    setActiveDialog(null);
  };

  const initials = userInitials(context.user.displayName, context.user.githubLogin);
  const githubAvatarUrl =
    context.user.avatarUrl ||
    `https://github.com/${encodeURIComponent(context.user.githubLogin)}.png?size=64`;
  const showAvatarImage = Boolean(githubAvatarUrl) && avatarFailedFor !== githubAvatarUrl;

  return (
    <div data-dockyard-org-switcher="true">
      <SidebarMenu>
        <SidebarMenuItem>
          <Menu>
            <MenuTrigger
              render={
                <SidebarMenuButton size="lg" aria-label={gt("Account and organization menu")} />
              }
            >
              {showAvatarImage ? (
                <img
                  src={githubAvatarUrl}
                  alt={context.user.displayName}
                  onError={() => setAvatarFailedFor(githubAvatarUrl)}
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
                <span className="truncate text-xs font-medium text-foreground">
                  {context.user.displayName || `@${context.user.githubLogin}`}
                </span>
                <span className="truncate text-2xs text-muted-foreground">
                  {context.activeOrg.name}
                </span>
              </div>
              <ChevronsUpDownIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
            </MenuTrigger>
            <MenuPopup align="start" side="top">
              <MenuGroup>
                <MenuGroupLabel>
                  <T>
                    Signed in as <Var>@{context.user.githubLogin}</Var>
                  </T>
                </MenuGroupLabel>
                {context.orgs.map((org) => (
                  <MenuItem key={org.orgId} onClick={() => void handleSwitchOrg(org.orgId)}>
                    <Building2Icon />
                    <span className="flex-1 truncate">{org.name}</span>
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
              <MenuItem onClick={() => openDialog("add-repo")}>
                <FolderGit2Icon />
                <T>Add GitHub repository</T>
              </MenuItem>
              <MenuItem onClick={() => openDialog("create-org")}>
                <PlusIcon />
                <T>Create organization</T>
              </MenuItem>
              <MenuItem onClick={() => openDialog("join-org")}>
                <TicketIcon />
                <T>Join with invite code</T>
              </MenuItem>
              {context.activeOrg.role === "admin" ? (
                <MenuItem onClick={() => openDialog("invite")}>
                  <UserPlusIcon />
                  <T>Invite teammates</T>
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
            <div className="flex flex-col gap-2">
              <Input
                autoFocus
                aria-label={gt("Organization name")}
                placeholder={gt("e.g. semistrict")}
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
        open={activeDialog === "join-org"}
        onOpenChange={(open) => {
          if (!open && !busy) setActiveDialog(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Join organization</T>
            </DialogTitle>
            <DialogDescription>
              <T>Enter an invite code shared by an organization admin.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              <Input
                autoFocus
                aria-label={gt("Invite code")}
                placeholder={gt("DY7-XXXXXXXX")}
                value={inviteCodeInput}
                onChange={(event) => setInviteCodeInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleJoinOrg();
                }}
              />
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
              disabled={busy || inviteCodeInput.trim().length === 0}
              aria-busy={busy}
              onClick={() => void handleJoinOrg()}
            >
              {busy ? <Spinner /> : null}
              {busy ? <T>Joining…</T> : <T>Join</T>}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={activeDialog === "invite"}
        onOpenChange={(open) => {
          if (!open && !busy) setActiveDialog(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>
                Invite teammates to <Var>{context.activeOrg.name}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Generate an invite code teammates can use to join this organization and view shared
                threads.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              {generatedInvite ? (
                <div className="flex items-center gap-2">
                  <Input
                    readOnly
                    aria-label={gt("Generated invite code")}
                    value={generatedInvite}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <Button size="sm" variant="outline" onClick={handleCopyInvite}>
                    {copiedInvite ? <CheckIcon /> : <CopyIcon />}
                    {copiedInvite
                      ? gt("Copied")
                      : gt("Copy", { $context: "verb, copy invite code" })}
                  </Button>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  <T>Invite codes remain valid for 7 days and can be used up to 25 times.</T>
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
            <Button
              size="sm"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void handleGenerateInvite()}
            >
              {busy ? <Spinner /> : null}
              {busy
                ? gt("Generating…")
                : generatedInvite
                  ? gt("Generate another")
                  : gt("Generate invite code")}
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
                  aria-label={gt("GitHub repository")}
                  placeholder={gt("owner/repo")}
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
                      title={gt("Pairing QR code")}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      <T>Pairing URL</T>
                    </span>
                    <div className="flex items-center gap-2">
                      <Input
                        readOnly
                        aria-label={gt("Pairing URL")}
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
                          ? gt("Copied")
                          : gt("Copy", { $context: "verb, copy pairing link" })}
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
                        aria-label={gt("One-time pairing code")}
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
                          ? gt("Copied")
                          : gt("Copy", { $context: "verb, copy pairing code" })}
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
    </div>
  );
}
