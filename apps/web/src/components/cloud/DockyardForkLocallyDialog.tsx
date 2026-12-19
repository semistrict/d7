import {
  AuthOrchestrationOperateScope,
  CommandId,
  MessageId,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ServerConfig,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { createModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  CopyIcon,
  FolderGit2Icon,
  GitBranchIcon,
  LaptopIcon,
  RefreshCwIcon,
  TerminalIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { randomUUID } from "~/lib/utils";
import { getThreadForkContext, type ThreadForkContext } from "~/lib/workstreamsApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProjects } from "~/state/entities";
import {
  readEnvironmentProviders,
  useConnectedEnvironmentIds,
  useEnvironments,
} from "~/state/environments";
import { orchestrationLaunchThread, projectsEnsureScratchCommand } from "~/state/orchestration";
import { environmentServerConfigsAtom } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

function resolveLaunchModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  config: ServerConfig | null | undefined,
): ModelSelection | null {
  const preferred = config?.settings.defaultModelSelection;
  if (preferred) {
    const provider = providers.find(
      (entry) =>
        entry.instanceId === preferred.instanceId && entry.enabled && entry.status === "ready",
    );
    if (provider) {
      return preferred;
    }
  }
  const readyProvider = providers.find(
    (entry) => entry.enabled && entry.status === "ready" && entry.models.length > 0,
  );
  const firstModel = readyProvider?.models[0];
  if (!readyProvider || !firstModel) return null;
  return createModelSelection(readyProvider.instanceId, firstModel.slug);
}

function formatGitCheckoutCommand(branch: string): string {
  const safeBranch = /^[A-Za-z0-9._/@+-]+$/.test(branch)
    ? branch
    : `'${branch.replace(/'/g, "'\\''")}'`;
  return `git fetch origin && git checkout ${safeBranch}`;
}

function findMatchingLocalProjectId(
  envProjects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  }>,
  context: ThreadForkContext,
): ProjectId | null {
  if (envProjects.length === 0) return null;
  if (context.projectId) {
    const exact = envProjects.find((project) => project.id === context.projectId);
    if (exact) return exact.id;
  }
  const repoSegment = context.repoFullName?.split("/").at(-1)?.trim().toLowerCase();
  if (repoSegment) {
    const byName = envProjects.find(
      (project) =>
        project.title.trim().toLowerCase() === repoSegment ||
        project.workspaceRoot.replace(/\/+$/, "").toLowerCase().endsWith(`/${repoSegment}`),
    );
    if (byName) return byName.id;
  }
  return envProjects[0]!.id;
}

interface ForkContextFetchState {
  readonly status: "loading" | "ready" | "error";
  readonly data: ThreadForkContext | null;
  readonly error: string | null;
}

function DockyardForkLocallyDialogContent({
  sourceEnvironmentId,
  threadId,
  onClose,
}: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const allProjects = useProjects();
  const runLaunchThread = useAtomCommand(orchestrationLaunchThread, {
    reportFailure: false,
  });
  const runEnsureScratch = useAtomCommand(projectsEnsureScratchCommand, {
    reportFailure: false,
  });

  const [fetchState, setFetchState] = useState<ForkContextFetchState>({
    status: "loading",
    data: null,
    error: null,
  });
  const [retryNonce, setRetryNonce] = useState(0);
  const [launchingEnvId, setLaunchingEnvId] = useState<EnvironmentId | null>(null);
  const [selectedProjectByEnv, setSelectedProjectByEnv] = useState<Record<string, ProjectId>>({});
  const [copiedField, setCopiedField] = useState<"checkout" | "prompt" | null>(null);
  const mountedRef = useRef(true);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount state and clears the copied-state timer on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads fork context from Dockyard when mounted or retried
  useEffect(() => {
    if (retryNonce < 0) return;
    let cancelled = false;
    void getThreadForkContext(threadId).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setFetchState({ status: "error", data: null, error: result.error });
        return;
      }
      setFetchState({ status: "ready", data: result.data, error: null });
    });
    return () => {
      cancelled = true;
    };
  }, [retryNonce, threadId]);

  const forkContext = fetchState.data;
  const connectedIdSet = new Set(connectedEnvironmentIds);
  const otherConnectedEnvironments = environments.filter(
    (env) =>
      env.environmentId !== sourceEnvironmentId &&
      connectedIdSet.has(env.environmentId) &&
      readEnvironmentScope(env.environmentId, AuthOrchestrationOperateScope),
  );

  const checkoutCommand = forkContext?.branch ? formatGitCheckoutCommand(forkContext.branch) : null;
  const handoffPrompt = forkContext
    ? forkContext.summaryPrompt.trim() || forkContext.transcriptMarkdown.trim()
    : "";

  const handleCopy = (field: "checkout" | "prompt", text: string) => {
    if (!text) return;
    void writeTextToClipboard(text).then(
      (didCopy) => {
        if (!didCopy || !mountedRef.current) return;
        if (copyResetTimerRef.current !== null) {
          clearTimeout(copyResetTimerRef.current);
        }
        setCopiedField(field);
        copyResetTimerRef.current = setTimeout(() => {
          copyResetTimerRef.current = null;
          if (mountedRef.current) {
            setCopiedField(null);
          }
        }, 2000);
        toastManager.add({
          type: "success",
          title:
            field === "checkout"
              ? gt`Copied git checkout command`
              : gt`Copied handoff prompt to clipboard`,
        });
      },
      (error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Could not copy to clipboard`,
          description: error instanceof Error ? error.message : undefined,
        });
      },
    );
  };

  const handleLaunchOnEnvironment = async (
    targetEnvironmentId: EnvironmentId,
    label: string,
    chosenProjectId: ProjectId | null,
  ) => {
    if (!forkContext || launchingEnvId !== null) return;
    const serverConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(targetEnvironmentId);
    const providers =
      readEnvironmentProviders(targetEnvironmentId) ?? serverConfig?.providers ?? [];
    const modelSelection = resolveLaunchModelSelection(providers, serverConfig);
    if (!modelSelection) {
      toastManager.add({
        type: "error",
        title: gt`No provider ready on ${{ environment: label }}`,
        description: gt`Connect a provider on that machine before launching a local thread.`,
      });
      return;
    }

    setLaunchingEnvId(targetEnvironmentId);
    let targetProjectId = chosenProjectId;

    if (!targetProjectId) {
      const scratchResult = await runEnsureScratch({
        environmentId: targetEnvironmentId,
        input: {},
      });
      if (scratchResult._tag !== "Success") {
        if (mountedRef.current) {
          setLaunchingEnvId(null);
        }
        const err = squashAtomCommandFailure(scratchResult);
        toastManager.add({
          type: "error",
          title: gt`Could not launch thread on ${{ environment: label }}`,
          description: err instanceof Error ? err.message : gt`Could not prepare workspace.`,
        });
        return;
      }
      targetProjectId = scratchResult.value.projectId;
    }

    const runtimeMode = serverConfig?.managedPolicy?.limits?.maxRuntimeMode ?? "approval-required";
    const launchResult = await runLaunchThread({
      environmentId: targetEnvironmentId,
      input: {
        commandId: CommandId.make(randomUUID()),
        creationSource: "web",
        projectId: targetProjectId,
        title: TrimmedNonEmptyString.make(forkContext.title.trim() || "Forked thread"),
        generateTitle: false,
        modelSelection,
        runtimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          messageId: MessageId.make(randomUUID()),
          text: handoffPrompt,
          attachments: [],
        },
      },
    });
    if (mountedRef.current) {
      setLaunchingEnvId(null);
    }

    if (launchResult._tag !== "Success") {
      const err = squashAtomCommandFailure(launchResult);
      toastManager.add({
        type: "error",
        title: gt`Could not launch thread on ${{ environment: label }}`,
        description: err instanceof Error ? err.message : gt`An error occurred.`,
      });
      return;
    }

    toastManager.add({
      type: "success",
      title: gt`Launched forked thread on ${{ environment: label }}`,
    });
    if (!mountedRef.current) return;
    onClose();
    void navigate({
      to: "/$environmentId/$threadId",
      params: {
        environmentId: targetEnvironmentId,
        threadId: launchResult.value.threadId,
      },
    });
  };

  return (
    <>
      <DialogPanel>
        {fetchState.status === "loading" ? (
          <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <Spinner size="sm" tone="muted" />
            <T>Preparing local handoff…</T>
          </div>
        ) : fetchState.status === "error" ? (
          <div className="flex flex-col items-center justify-center gap-3 py-6 text-center">
            <p className="text-sm text-destructive-foreground">{fetchState.error}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setFetchState({ status: "loading", data: null, error: null });
                setRetryNonce((count) => count + 1);
              }}
            >
              <RefreshCwIcon />
              <T>Retry</T>
            </Button>
          </div>
        ) : forkContext ? (
          <div className="space-y-4">
            {forkContext.repoFullName || forkContext.branch ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {forkContext.repoFullName ? (
                  <Badge variant="outline" size="sm">
                    <FolderGit2Icon />
                    <span className="max-w-64 truncate font-mono">{forkContext.repoFullName}</span>
                  </Badge>
                ) : null}
                {forkContext.branch ? (
                  <Badge variant="outline" size="sm">
                    <GitBranchIcon />
                    <span className="max-w-52 truncate font-mono">{forkContext.branch}</span>
                  </Badge>
                ) : null}
              </div>
            ) : null}

            {otherConnectedEnvironments.length > 0 ? (
              <div className="space-y-2">
                <div className="text-xs font-medium text-muted-foreground">
                  <T>Connected local environments</T>
                </div>
                <div className="space-y-2">
                  {otherConnectedEnvironments.map((env) => {
                    const envProjects = allProjects.filter(
                      (project) =>
                        project.environmentId === env.environmentId && !project.isScratch,
                    );
                    const chosenProjectId =
                      selectedProjectByEnv[env.environmentId] ??
                      findMatchingLocalProjectId(envProjects, forkContext);
                    const chosenProjectLabel =
                      envProjects.find((project) => project.id === chosenProjectId)?.title ??
                      gt`No project`;
                    const isLaunching = launchingEnvId === env.environmentId;
                    return (
                      <div
                        key={env.environmentId}
                        className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                            <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="truncate">{env.label}</span>
                          </div>
                          {envProjects.length > 1 ? (
                            <div className="max-w-60">
                              <Select
                                value={chosenProjectId ?? ""}
                                onValueChange={(value) => {
                                  if (typeof value === "string" && value) {
                                    setSelectedProjectByEnv((prev) => ({
                                      ...prev,
                                      [env.environmentId]: value as ProjectId,
                                    }));
                                  }
                                }}
                              >
                                <SelectTrigger size="xs">
                                  <SelectValue>{chosenProjectLabel}</SelectValue>
                                </SelectTrigger>
                                <SelectPopup>
                                  {envProjects.map((project) => (
                                    <SelectItem key={project.id} value={project.id}>
                                      {project.title}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                            </div>
                          ) : envProjects.length === 1 ? (
                            <p className="truncate text-xs text-muted-foreground">
                              {envProjects[0]!.title}
                            </p>
                          ) : (
                            <p className="text-xs text-muted-foreground">
                              <T>Starts in scratch workspace</T>
                            </p>
                          )}
                        </div>
                        <Button
                          size="xs"
                          disabled={launchingEnvId !== null}
                          onClick={() =>
                            void handleLaunchOnEnvironment(
                              env.environmentId,
                              env.label,
                              chosenProjectId,
                            )
                          }
                        >
                          {isLaunching ? <Spinner size="xs" /> : <LaptopIcon />}
                          <T>
                            Launch on <Var>{env.label}</Var>
                          </T>
                        </Button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
                <T>
                  No local machine connected right now. Copy the commands below to continue in your
                  local terminal or editor.
                </T>
              </div>
            )}

            {checkoutCommand ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <TerminalIcon className="size-3.5" />
                    <T>Git checkout</T>
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => handleCopy("checkout", checkoutCommand)}
                  >
                    {copiedField === "checkout" ? <CheckIcon /> : <CopyIcon />}
                    <T>Copy git checkout command</T>
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs text-foreground">
                  {checkoutCommand}
                </pre>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Handoff prompt</T>
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!handoffPrompt}
                  onClick={() => handleCopy("prompt", handoffPrompt)}
                >
                  {copiedField === "prompt" ? <CheckIcon /> : <CopyIcon />}
                  <T>Copy handoff prompt</T>
                </Button>
              </div>
              <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs leading-relaxed text-muted-foreground">
                {handoffPrompt}
              </pre>
            </div>
          </div>
        ) : null}
      </DialogPanel>

      <DialogFooter>
        <Button size="sm" variant="outline" disabled={launchingEnvId !== null} onClick={onClose}>
          <T>Close</T>
        </Button>
      </DialogFooter>
    </>
  );
}

export function DockyardForkLocallyDialog({
  open,
  onOpenChange,
  sourceEnvironmentId,
  threadId,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <LaptopIcon className="size-4 text-muted-foreground" />
              <T>Fork locally</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              Continue this thread on your own connected machine or copy the git checkout and
              handoff prompt to run locally.
            </T>
          </DialogDescription>
        </DialogHeader>

        {open ? (
          <DockyardForkLocallyDialogContent
            key={threadId}
            sourceEnvironmentId={sourceEnvironmentId}
            threadId={threadId}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
