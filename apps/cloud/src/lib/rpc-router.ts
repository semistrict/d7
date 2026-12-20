import { ORCHESTRATION_V2_WS_METHODS, WS_METHODS } from "@t3tools/contracts";

export type AllT3RpcMethod =
  | (typeof WS_METHODS)[keyof typeof WS_METHODS]
  | (typeof ORCHESTRATION_V2_WS_METHODS)[keyof typeof ORCHESTRATION_V2_WS_METHODS];

/** Compile-time exhaustive routing table: adding an upstream RPC breaks typecheck until classified here. */
export type RpcRoutePolicy = "hub" | "thread" | "thread_or_hub" | "quiet_stream" | "unsupported";

export const THREAD_WORKSPACES_PREFIX = "/workspace/threads/";

export function threadWorkspacePath(threadId: string): string {
  return `${THREAD_WORKSPACES_PREFIX}${threadId}`;
}

export function extractThreadIdFromWorkspacePath(
  rawPath: string | null | undefined,
): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith(THREAD_WORKSPACES_PREFIX)) return null;
  const rest = trimmed.slice(THREAD_WORKSPACES_PREFIX.length);
  const slashIdx = rest.indexOf("/");
  const segment = (slashIdx >= 0 ? rest.slice(0, slashIdx) : rest).trim();
  if (!segment || segment === "." || segment === "..") return null;
  return segment;
}

export const RPC_ROUTE_POLICY: Readonly<Record<AllT3RpcMethod, RpcRoutePolicy>> = {
  // ── Orchestration V2 ────────────────────────────────────────────────────
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: "hub",
  [ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]: "hub",
  [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: "hub",
  [ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds]: "hub",
  [ORCHESTRATION_V2_WS_METHODS.getThreadTitles]: "hub",
  [ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata]: "hub",
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: "hub",
  [ORCHESTRATION_V2_WS_METHODS.searchThreads]: "hub",
  [ORCHESTRATION_V2_WS_METHODS.launchThread]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.getTurnDiff]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.searchThread]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.searchThreadStream]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.getWorkflowScript]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.getNativeChildWork]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: "thread",
  [ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion]: "thread",

  // ── Projects & Workspace Files (thread sandbox for live files, hub for metadata/org) ──
  [WS_METHODS.projectsListEntries]: "thread",
  [WS_METHODS.projectsListIgnoredFiles]: "thread",
  [WS_METHODS.projectsReadFile]: "thread",
  [WS_METHODS.projectsSearchContents]: "thread",
  [WS_METHODS.projectsSearchEntries]: "thread",
  [WS_METHODS.projectsWriteFile]: "thread",
  [WS_METHODS.projectsMutate]: "hub",
  [WS_METHODS.projectsEnsureScratch]: "hub",
  [WS_METHODS.projectsCreateNew]: "hub",
  [WS_METHODS.projectsCreateFromThread]: "thread",

  [WS_METHODS.filesystemBrowse]: "thread_or_hub",
  [WS_METHODS.filesystemGetMetadata]: "thread_or_hub",
  [WS_METHODS.workspaceListFolders]: "thread_or_hub",
  [WS_METHODS.workspaceScanFolders]: "thread_or_hub",
  [WS_METHODS.workspaceTaskFolder]: "thread_or_hub",
  [WS_METHODS.workspaceAddTaskFolderRepository]: "thread",
  [WS_METHODS.workspaceLayoutCommands]: "thread_or_hub",
  [WS_METHODS.workspaceApproveLayoutCommands]: "thread_or_hub",

  // ── Attachments & Assets (R2 in hub for chat uploads, thread sandbox for workspace files) ──
  [WS_METHODS.attachmentsCreateUploadUrl]: "hub",
  [WS_METHODS.attachmentsDelete]: "hub",
  [WS_METHODS.assetsPersistChatAttachments]: "hub",
  [WS_METHODS.assetsCreateUrl]: "thread_or_hub",

  // ── MCP Apps & Agent Sessions ───────────────────────────────────────────
  [WS_METHODS.mcpAppsCallTool]: "thread",
  [WS_METHODS.mcpAppsToolInfo]: "thread",
  [WS_METHODS.mcpAppsReadResource]: "thread",
  [WS_METHODS.mcpAppsUpdateModelContext]: "thread",
  [WS_METHODS.toolsList]: "thread_or_hub",
  [WS_METHODS.toolsAgentMcpServers]: "thread_or_hub",
  [WS_METHODS.mcpGatewayServers]: "hub",
  [WS_METHODS.mcpServerIcons]: "hub",
  [WS_METHODS.mcpGatewaySignInStart]: "hub",
  [WS_METHODS.mcpGatewaySignInComplete]: "hub",
  [WS_METHODS.mcpGatewaySignOut]: "hub",
  [WS_METHODS.agentSessionsScan]: "thread_or_hub",
  [WS_METHODS.agentSessionsImport]: "thread",

  // ── Providers ───────────────────────────────────────────────────────────
  [WS_METHODS.providerUploadFeedback]: "thread",
  [WS_METHODS.providerMcpSignInStart]: "thread",
  [WS_METHODS.providerMcpSignInComplete]: "thread",
  [WS_METHODS.providerAuthStart]: "thread",
  [WS_METHODS.providerConsumeResetCredit]: "thread",
  [WS_METHODS.providerAuthComplete]: "thread",
  [WS_METHODS.chatGptReconnectProfile]: "thread",
  [WS_METHODS.chatGptImportProfile]: "thread",
  [WS_METHODS.chatGptHandoffSubscribe]: "quiet_stream",
  [WS_METHODS.providerAuthRespond]: "thread",
  [WS_METHODS.providerAuthCancel]: "thread",
  [WS_METHODS.providerAuthRemoveMethod]: "thread",
  [WS_METHODS.providerAuthLogout]: "thread",
  [WS_METHODS.providerAuthSubscribe]: "quiet_stream",
  [WS_METHODS.providerInstallStart]: "thread",
  [WS_METHODS.providerInstallCancel]: "thread",
  [WS_METHODS.providerInstallSubscribe]: "quiet_stream",
  [WS_METHODS.providerInstallRemove]: "thread",

  // ── Git / VCS / Diff Review ─────────────────────────────────────────────
  [WS_METHODS.vcsListRefs]: "thread_or_hub",
  [WS_METHODS.vcsPull]: "thread",
  [WS_METHODS.vcsRefreshStatus]: "thread",
  [WS_METHODS.vcsRefreshBranch]: "thread",
  [WS_METHODS.vcsCreateWorktree]: "thread",
  [WS_METHODS.vcsRemoveWorktree]: "thread",
  [WS_METHODS.vcsCreateRef]: "thread",
  [WS_METHODS.vcsSwitchRef]: "thread",
  [WS_METHODS.vcsInit]: "thread",
  [WS_METHODS.subscribeVcsStatus]: "thread_or_hub",
  [WS_METHODS.subscribeVcsBranch]: "thread_or_hub",
  [WS_METHODS.subscribeWorktreeSetup]: "quiet_stream",
  [WS_METHODS.worktreeSetupCancel]: "thread",

  [WS_METHODS.gitRunStackedAction]: "thread",
  [WS_METHODS.gitResolvePullRequest]: "thread_or_hub",
  [WS_METHODS.gitPreparePullRequestThread]: "thread",

  [WS_METHODS.reviewGetBranchCommits]: "thread",
  [WS_METHODS.reviewGetDiffPreview]: "thread",
  [WS_METHODS.reviewGetDiffFileContents]: "thread",

  // ── Terminals (per-thread sandbox) ──────────────────────────────────────
  [WS_METHODS.terminalOpen]: "thread",
  [WS_METHODS.terminalAttach]: "thread",
  [WS_METHODS.terminalObserve]: "thread",
  [WS_METHODS.terminalWrite]: "thread",
  [WS_METHODS.terminalResize]: "thread",
  [WS_METHODS.terminalClear]: "thread",
  [WS_METHODS.terminalClose]: "thread",
  [WS_METHODS.subscribeTerminalMetadata]: "thread_or_hub",

  // ── Built-in Browser / Preview (per-thread sandbox) ─────────────────────
  [WS_METHODS.previewOpen]: "thread",
  [WS_METHODS.previewResize]: "thread",
  [WS_METHODS.previewAdjust]: "thread",
  [WS_METHODS.previewClose]: "thread",
  [WS_METHODS.previewList]: "thread_or_hub",
  [WS_METHODS.previewClearProfile]: "thread",
  [WS_METHODS.previewReportProfiles]: "hub",
  [WS_METHODS.previewReportStatus]: "hub",
  [WS_METHODS.previewStopLocalServer]: "thread",
  [WS_METHODS.subscribePreviewEvents]: "thread_or_hub",
  [WS_METHODS.subscribeDiscoveredLocalServers]: "thread_or_hub",

  // ── Server Control Plane, Settings, Keybindings & Diagnostics ───────────
  [WS_METHODS.serverProbe]: "hub",
  [WS_METHODS.subscribeServerLifecycle]: "hub",
  [WS_METHODS.serverGetConfig]: "hub",
  [WS_METHODS.subscribeServerConfig]: "hub",
  [WS_METHODS.serverRefreshProviders]: "hub",
  [WS_METHODS.serverGetProviderRuntimeModeLimits]: "hub",
  [WS_METHODS.serverUpdateProvider]: "hub",
  [WS_METHODS.serverGetSettings]: "hub",
  [WS_METHODS.serverUpdateSettings]: "hub",
  [WS_METHODS.serverUpsertKeybinding]: "hub",
  [WS_METHODS.serverRemoveKeybinding]: "hub",
  [WS_METHODS.serverDiscoverSourceControl]: "hub",
  [WS_METHODS.serverGetNpmRelease]: "hub",
  [WS_METHODS.serverReportClientActivity]: "hub",
  [WS_METHODS.serverGetStorageCleanupReport]: "hub",
  [WS_METHODS.serverGetDatabaseStorage]: "hub",
  [WS_METHODS.serverRunStorageCleanup]: "hub",
  [WS_METHODS.serverReclaimDatabaseSpace]: "hub",
  [WS_METHODS.serverGetTraceDiagnostics]: "thread_or_hub",
  [WS_METHODS.serverGetProcessDiagnostics]: "thread_or_hub",
  [WS_METHODS.serverGetHostResources]: "thread_or_hub",
  [WS_METHODS.serverGetProcessResourceHistory]: "thread_or_hub",
  [WS_METHODS.serverGetResourceTelemetryHistory]: "thread_or_hub",
  [WS_METHODS.serverRetryResourceTelemetry]: "thread_or_hub",
  [WS_METHODS.serverGetUsageSummary]: "thread_or_hub",
  [WS_METHODS.serverRefreshUsageRates]: "thread_or_hub",
  [WS_METHODS.serverCheckOtlpEndpoint]: "thread_or_hub",
  [WS_METHODS.serverCheckSecretSource]: "thread_or_hub",
  [WS_METHODS.serverListTextGeneratorModels]: "hub",
  [WS_METHODS.serverPrepareTriage]: "thread",
  [WS_METHODS.serverSignalProcess]: "thread",
  [WS_METHODS.subscribeAuthAccess]: "hub",
  [WS_METHODS.subscribeResourceTelemetry]: "thread_or_hub",

  // ── ACP Registry ────────────────────────────────────────────────────────
  [WS_METHODS.serverSearchAcpRegistry]: "thread_or_hub",
  [WS_METHODS.serverPrepareAcpRegistryAgent]: "thread",
  [WS_METHODS.serverUninstallAcpRegistryManagedBinary]: "thread",
  [WS_METHODS.serverAcceptAcpRegistryUrlAuth]: "thread",
  [WS_METHODS.serverListAcpRegistrySessions]: "thread_or_hub",
  [WS_METHODS.serverImportAcpRegistrySession]: "thread",
  [WS_METHODS.serverDeleteAcpRegistrySession]: "thread",
  [WS_METHODS.serverListAcpRegistryProviders]: "thread_or_hub",
  [WS_METHODS.serverSetAcpRegistryProvider]: "thread",
  [WS_METHODS.serverDisableAcpRegistryProvider]: "thread",
  [WS_METHODS.serverLogoutAcpRegistry]: "thread",

  // ── Peer Links ──────────────────────────────────────────────────────────
  [WS_METHODS.peerLinksList]: "hub",
  [WS_METHODS.peerLinksNames]: "hub",
  [WS_METHODS.peerLinksLink]: "unsupported",
  [WS_METHODS.peerLinksUnlink]: "unsupported",
  [WS_METHODS.peerLinksAnswerRequest]: "unsupported",
  [WS_METHODS.peerLinksSubscribeThread]: "unsupported",
  [WS_METHODS.peerLinksThreadHistoryPage]: "unsupported",
  [WS_METHODS.peerLinksThreadItem]: "unsupported",
  [WS_METHODS.peerLinksPairClient]: "unsupported",
  [WS_METHODS.peerLinksPairLink]: "unsupported",

  // ── Workflows ───────────────────────────────────────────────────────────
  [WS_METHODS.workflowsSubscribe]: "quiet_stream",
  [WS_METHODS.workflowsCounts]: "hub",
  [WS_METHODS.workflowsGet]: "thread_or_hub",
  [WS_METHODS.workflowsAbout]: "thread_or_hub",
  [WS_METHODS.workflowsAnswer]: "thread",
  [WS_METHODS.workflowsResume]: "thread",
  [WS_METHODS.workflowsCancel]: "thread",
  [WS_METHODS.workflowsGetDefinition]: "thread_or_hub",
  [WS_METHODS.workflowsSaveDefinition]: "thread",
  [WS_METHODS.workflowsDeleteDefinition]: "thread",

  // ── Scheduled Tasks (DO SQLite + Cloudflare Alarms in WorkspaceHubDO) ───
  [WS_METHODS.scheduledTasksSubscribe]: "hub",
  [WS_METHODS.scheduledTasksUpsert]: "hub",
  [WS_METHODS.scheduledTasksSetEnabled]: "hub",
  [WS_METHODS.scheduledTasksDelete]: "hub",
  [WS_METHODS.scheduledTasksRunNow]: "hub",
  [WS_METHODS.scheduledTasksRotateWebhookToken]: "hub",
  [WS_METHODS.scheduledTasksListWebhookDeliveries]: "hub",
  [WS_METHODS.scheduledTasksGetWebhookDelivery]: "hub",

  // ── Home Widgets ─────────────────────────────────────────────────────────
  [WS_METHODS.homeWidgetsSubscribe]: "hub",
  [WS_METHODS.homeWidgetsDelete]: "hub",
  [WS_METHODS.homeWidgetsApplyEdits]: "hub",

  // ── Interactive Requests & Guest Share ──────────────────────────────────
  [WS_METHODS.secretsAnswerRequest]: "thread",
  [WS_METHODS.secretsStorePasted]: "hub",
  [WS_METHODS.agentFeedbackAnswerRequest]: "thread",
  [WS_METHODS.guestShareCreate]: "thread",

  // ── Pull Requests (Direct GitHub API in hub when no thread, sandbox when thread active) ──
  [WS_METHODS.pullRequestsList]: "thread_or_hub",
  [WS_METHODS.pullRequestsListStats]: "thread_or_hub",
  [WS_METHODS.pullRequestsFilterOptions]: "thread_or_hub",
  [WS_METHODS.pullRequestsSummary]: "thread_or_hub",
  [WS_METHODS.pullRequestsRouting]: "thread_or_hub",
  [WS_METHODS.pullRequestsRoutingIdentity]: "thread_or_hub",
  [WS_METHODS.pullRequestsStack]: "thread_or_hub",
  [WS_METHODS.pullRequestsLinkedThreads]: "hub",
  [WS_METHODS.pullRequestsDetail]: "thread_or_hub",
  [WS_METHODS.pullRequestsPreview]: "thread_or_hub",
  [WS_METHODS.pullRequestsChecks]: "thread_or_hub",
  [WS_METHODS.pullRequestsArtifacts]: "thread_or_hub",
  [WS_METHODS.pullRequestsActivity]: "thread_or_hub",
  [WS_METHODS.pullRequestsReviewGuide]: "thread_or_hub",
  [WS_METHODS.pullRequestsGenerateReviewGuide]: "thread",
  [WS_METHODS.pullRequestsThreadComments]: "thread_or_hub",
  [WS_METHODS.pullRequestsDiffFileContents]: "thread_or_hub",
  [WS_METHODS.pullRequestsFilesViewed]: "thread_or_hub",
  [WS_METHODS.pullRequestsChangeBreakdown]: "thread_or_hub",
  [WS_METHODS.pullRequestsSetFilesViewed]: "thread_or_hub",
  [WS_METHODS.pullRequestsRunAction]: "thread_or_hub",
  [WS_METHODS.pullRequestsUpdate]: "thread_or_hub",
  [WS_METHODS.pullRequestsComment]: "thread_or_hub",
  [WS_METHODS.pullRequestsUpdateComment]: "thread_or_hub",
  [WS_METHODS.pullRequestsSubmitReview]: "thread_or_hub",
  [WS_METHODS.pullRequestsReplyToThread]: "thread_or_hub",
  [WS_METHODS.pullRequestsSetThreadResolution]: "thread_or_hub",
  [WS_METHODS.pullRequestsSetReaction]: "thread_or_hub",
  [WS_METHODS.pullRequestsInvalidate]: "thread_or_hub",
  [WS_METHODS.pullRequestsReportState]: "hub",
  [WS_METHODS.pullRequestsSubscribeRefreshes]: "quiet_stream",
  [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: "quiet_stream",
  [WS_METHODS.pullRequestsReviewerCandidates]: "thread_or_hub",
  [WS_METHODS.pullRequestsRequestReviewers]: "thread_or_hub",
  [WS_METHODS.pullRequestsLabelCandidates]: "thread_or_hub",
  [WS_METHODS.pullRequestsSetLabels]: "thread_or_hub",

  // ── Issues & Trackers ───────────────────────────────────────────────────
  [WS_METHODS.issuesList]: "thread_or_hub",
  [WS_METHODS.issuesSummaries]: "thread_or_hub",
  [WS_METHODS.issuesDetail]: "thread_or_hub",
  [WS_METHODS.issuesComments]: "thread_or_hub",
  [WS_METHODS.issuesTemplates]: "thread_or_hub",
  [WS_METHODS.issuesCandidates]: "thread_or_hub",
  [WS_METHODS.issuesCreate]: "thread_or_hub",
  [WS_METHODS.issuesComment]: "thread_or_hub",
  [WS_METHODS.issuesUpdate]: "thread_or_hub",
  [WS_METHODS.issuesSetState]: "thread_or_hub",
  [WS_METHODS.issuesReact]: "thread_or_hub",
  [WS_METHODS.issuesLinkedThreads]: "hub",
  [WS_METHODS.issueTrackersList]: "hub",
  [WS_METHODS.issueTrackersConnect]: "unsupported",
  [WS_METHODS.issueTrackersBindProject]: "unsupported",

  // ── Source Control & Project Clones ─────────────────────────────────────
  [WS_METHODS.sourceControlLookupRepository]: "thread_or_hub",
  [WS_METHODS.sourceControlCloneRepository]: "thread",
  [WS_METHODS.sourceControlPublishRepository]: "thread",
  [WS_METHODS.sourceControlPublishHost]: "hub",
  [WS_METHODS.sourceControlSignInStart]: "unsupported",
  [WS_METHODS.sourceControlSignInWait]: "unsupported",
  [WS_METHODS.sourceControlSignInCancel]: "unsupported",
  [WS_METHODS.sourceControlAppAccess]: "hub",
  [WS_METHODS.sourceControlStarred]: "hub",
  [WS_METHODS.sourceControlStar]: "hub",
  [WS_METHODS.projectCloneStart]: "unsupported",
  [WS_METHODS.projectCloneCancel]: "unsupported",
  [WS_METHODS.projectCloneRetry]: "unsupported",
  [WS_METHODS.subscribeProjectClones]: "quiet_stream",

  // ── Desktop / Local-Host-Only RPCs ──────────────────────────────────────
  [WS_METHODS.shellOpenInEditor]: "unsupported",
  [WS_METHODS.serverUpdateServer]: "unsupported",
  [WS_METHODS.serverUpdateServerWithProgress]: "unsupported",
  [WS_METHODS.serverCommitDesktopUpdate]: "unsupported",
  [WS_METHODS.cloudGetRelayClientStatus]: "unsupported",
  [WS_METHODS.cloudInstallRelayClient]: "unsupported",
  [WS_METHODS.deviceConfigure]: "unsupported",
  [WS_METHODS.deviceList]: "unsupported",
  [WS_METHODS.deviceTestHost]: "unsupported",
  [WS_METHODS.deviceEasAccount]: "unsupported",
  [WS_METHODS.deviceSimlockIdentity]: "unsupported",
  [WS_METHODS.deviceOpen]: "unsupported",
  [WS_METHODS.deviceClose]: "unsupported",
  [WS_METHODS.deviceShutdown]: "unsupported",
  [WS_METHODS.deviceDetail]: "unsupported",
  [WS_METHODS.deviceAction]: "unsupported",
  [WS_METHODS.subscribeDeviceState]: "quiet_stream",
  [WS_METHODS.subscribeHtmlPreviewTheme]: "quiet_stream",
  [WS_METHODS.threadHandoffOptions]: "unsupported",
  [WS_METHODS.threadHandoffStart]: "unsupported",
  [WS_METHODS.threadHandoffCancel]: "unsupported",
  [WS_METHODS.threadHandoffAdopt]: "unsupported",
  [WS_METHODS.threadsMoveWorkspace]: "thread",
};

export function getRpcRoutePolicy(tag: string): RpcRoutePolicy | null {
  return Object.prototype.hasOwnProperty.call(RPC_ROUTE_POLICY, tag)
    ? RPC_ROUTE_POLICY[tag as AllT3RpcMethod]
    : null;
}
