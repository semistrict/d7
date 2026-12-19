import {
  type AuthEnvironmentScope,
  authScopeResponse,
  AuthSessionState,
  DEFAULT_SERVER_SETTINGS,
  ExecutionEnvironmentDescriptor,
  isMiniOrbThreadId,
  type KeybindingRule,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  MAX_KEYBINDINGS_COUNT,
  MINI_ORB_THREAD_ID,
  ORCHESTRATION_V2_WS_METHODS,
  PersistentThreadIdentity,
  patchPersistentThreadIdentity,
  PersistentThreadIdentityPatch,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ProviderInstanceMutation,
  type ResolvedKeybindingRule,
  type ServerSettings,
  type ServerSettingsPatch,
  USAGE_CONTRACT_VERSION,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  DEFAULT_KEYBINDINGS,
  compileResolvedKeybindingRule,
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
  parseKeybindingWhenExpression,
} from "@t3tools/shared/keybindings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { DurableObject } from "cloudflare:workers";
import * as Schema from "effect/Schema";
import { runSqlMigrations, type SqlMigration } from "../db/migrate.ts";
import {
  orgMemberStub,
  orgStub,
  resolveDefaultNewOrgBackendKind,
  sandboxVmStub,
  threadComputeStub,
  workspaceHubStub,
  type AppEnv,
} from "../env.ts";
import {
  createHubPendingAttachmentId,
  decodeDataUrl,
  extractAttachmentIdsFromRpcPayload,
  inferAttachmentExtension,
  parseAttachmentUuidFromId,
  r2AttachmentObjectKey,
  signHubAssetToken,
  signHubUploadToken,
} from "../lib/hub-attachments.ts";
import { OPENCODE_CATALOG_VERSION } from "../lib/cloudflare-models.ts";
import {
  buildDurablePiServerConfig,
  buildDurablePiServerProvider,
  DURABLE_PI_DEFAULT_MODEL_SLUG,
  ensureDurablePiEnabledInSettingsRecord,
  mergeDurablePiProviderIntoServerConfig,
} from "../lib/durable-pi-models.ts";
import { syncHotbedProjectsForOrg } from "../lib/hotbed-project-sync.ts";
import {
  buildCloudSourceControlDiscovery,
  fetchGitHubIssuesForProjects,
  fetchGitHubPullRequestsForProjects,
  fetchGitHubRepoRefs,
} from "../lib/hub-github.ts";
import {
  buildScheduledTaskFromUpsert,
  computeNextRunAtMs,
  type StoredScheduledTask,
} from "../lib/hub-scheduled-tasks.ts";
import {
  authorizeForeignRpcRequest,
  buildSanitizedForkTranscript,
  formatOrgMemberLabel,
  isAttachmentOwnedByThread,
  prepareMultiplayerDispatchCommand,
  signForeignAttachToken,
  synthesizeSharedThreadShell,
  verifyForeignAttachToken,
  type ForeignClientScope,
} from "../lib/multiplayer.ts";
import {
  emitLog,
  shouldLogRpcSuccess,
  summarizeRpcForLog,
  truncateText,
  type HubActivityEntry,
  type LogLevel,
} from "../lib/observability.ts";
import { extractThreadIdFromWorkspacePath, getRpcRoutePolicy } from "../lib/rpc-router.ts";
import { resolveOrgSandboxBackend } from "../lib/org-sandbox-config.ts";
import { mintSandboxBrokerToken, resolveContainerBrokerOrigin } from "../lib/sandbox-broker.ts";
import {
  hubIdForUserOrg,
  isDurablePiSandboxId,
  vmIdForDurablePiThread,
  vmIdForProviderProbe,
  vmIdForRepoBase,
  vmIdForThread,
} from "../lib/sandbox-runner.ts";
import type { CloudSession } from "../lib/session.ts";
import {
  buildAuthSessionState,
  buildEdgeFallbackServerConfig,
  type StoredOrgProject,
} from "../lib/t3-builders.ts";

const encodeDescriptor = Schema.encodeSync(Schema.toCodecJson(ExecutionEnvironmentDescriptor));
const encodeSessionState = Schema.encodeSync(Schema.toCodecJson(AuthSessionState));

const PART_PREFIX = "\u001e";
const SOCKET_FRAME_PART_BYTES = 48 * 1024;

const MIGRATIONS: ReadonlyArray<SqlMigration> = [
  {
    id: "001_workspace_hub_init",
    statements: [
      `CREATE TABLE IF NOT EXISTS hub_meta (
        id TEXT PRIMARY KEY NOT NULL,
        environment_id TEXT NOT NULL,
        shell_seq INTEGER NOT NULL DEFAULT 1,
        cached_server_config_json TEXT,
        cached_settings_json TEXT,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS thread_registry (
        thread_id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        sandbox_id TEXT NOT NULL,
        shell_json TEXT,
        parent_thread_id TEXT,
        root_thread_id TEXT,
        prewarmed_only INTEGER NOT NULL DEFAULT 0,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS distributed_tasks (
        child_thread_id TEXT PRIMARY KEY NOT NULL,
        parent_thread_id TEXT NOT NULL,
        parent_run_id TEXT,
        task_id TEXT,
        child_run_id TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        summary TEXT,
        executed_model TEXT,
        settled_delivered INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "002_thread_registry_archive_search",
    statements: [
      `ALTER TABLE thread_registry ADD COLUMN archived_at INTEGER`,
      `ALTER TABLE thread_registry ADD COLUMN search_text TEXT`,
    ],
  },
  {
    id: "003_hub_control_plane",
    statements: [
      `ALTER TABLE hub_meta ADD COLUMN keybindings_json TEXT`,
      `ALTER TABLE hub_meta ADD COLUMN owner_org_id TEXT`,
      `ALTER TABLE hub_meta ADD COLUMN owner_user_id TEXT`,
      `ALTER TABLE hub_meta ADD COLUMN broker_origin TEXT`,
      `CREATE TABLE IF NOT EXISTS hub_attachments (
        attachment_id TEXT PRIMARY KEY NOT NULL,
        uuid TEXT,
        thread_id TEXT,
        r2_key TEXT NOT NULL,
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        ext TEXT NOT NULL,
        kind TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        uploaded_at INTEGER,
        deleted_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_hub_attachments_uuid ON hub_attachments(uuid)`,
      `CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id TEXT PRIMARY KEY NOT NULL,
        task_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at INTEGER,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: "004_thread_usage_aggregation",
    statements: [`ALTER TABLE thread_registry ADD COLUMN usage_json TEXT`],
  },
  {
    id: "005_hub_hardening",
    statements: [
      `ALTER TABLE thread_registry ADD COLUMN pending_org_ops_json TEXT`,
      `ALTER TABLE thread_registry ADD COLUMN usage_tz TEXT`,
      `ALTER TABLE distributed_tasks ADD COLUMN client_request_id TEXT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_distributed_tasks_req ON distributed_tasks(parent_thread_id, client_request_id)`,
    ],
  },
  {
    id: "006_hub_server_config_version",
    statements: [`ALTER TABLE hub_meta ADD COLUMN cached_server_config_version TEXT`],
  },
  {
    id: "007_hub_activity_log",
    statements: [
      `CREATE TABLE IF NOT EXISTS hub_activity_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        level TEXT NOT NULL,
        event TEXT NOT NULL,
        ok INTEGER NOT NULL,
        thread_id TEXT,
        project_id TEXT,
        sandbox_id TEXT,
        rpc_method TEXT,
        command_type TEXT,
        duration_ms INTEGER,
        error TEXT,
        detail_json TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_hub_activity_log_ts ON hub_activity_log(ts DESC)`,
    ],
  },
  {
    id: "008_orb_realtime_voice",
    statements: [
      `CREATE TABLE IF NOT EXISTS orb_conversation_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        tool_name TEXT,
        tool_summary TEXT,
        tool_status TEXT,
        created_at INTEGER NOT NULL,
        provider TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS orb_system_issues (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        context TEXT,
        created_at TEXT NOT NULL
      )`,
    ],
  },
];

const MAX_PENDING_PART_BYTES = 16 * 1024 * 1024;

interface PendingOrgOp {
  readonly commandType: string;
  readonly payload: Record<string, unknown>;
}

function encodeKeybindingShortcut(shortcut: KeybindingShortcut): string | null {
  const modifiers: string[] = [];
  if (shortcut.modKey) modifiers.push("mod");
  if (shortcut.metaKey) modifiers.push("meta");
  if (shortcut.ctrlKey) modifiers.push("ctrl");
  if (shortcut.altKey) modifiers.push("alt");
  if (shortcut.shiftKey) modifiers.push("shift");
  if (!shortcut.key) return null;
  if (shortcut.key !== "+" && shortcut.key.includes("+")) return null;
  const key = shortcut.key === " " ? "space" : shortcut.key;
  return [...modifiers, key].join("+");
}

function encodeKeybindingWhenAst(node: KeybindingWhenNode): string {
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!(${encodeKeybindingWhenAst(node.node)})`;
    case "and":
      return `(${encodeKeybindingWhenAst(node.left)} && ${encodeKeybindingWhenAst(node.right)})`;
    case "or":
      return `(${encodeKeybindingWhenAst(node.left)} || ${encodeKeybindingWhenAst(node.right)})`;
  }
}

function keybindingRuleIdentity(rule: KeybindingRule): string {
  const shortcut = parseKeybindingShortcut(rule.key);
  const key = (shortcut && encodeKeybindingShortcut(shortcut)) ?? rule.key;
  if (rule.when === undefined) return JSON.stringify([rule.command, key, null]);
  const whenAst = parseKeybindingWhenExpression(rule.when);
  return JSON.stringify([
    rule.command,
    key,
    whenAst ? encodeKeybindingWhenAst(whenAst) : rule.when,
  ]);
}

function isSameKeybindingRule(left: KeybindingRule, right: KeybindingRule): boolean {
  return keybindingRuleIdentity(left) === keybindingRuleIdentity(right);
}

function isSameResolvedKeybindingRule(
  left: ResolvedKeybindingRule,
  right: ResolvedKeybindingRule,
): boolean {
  const lKey = encodeKeybindingShortcut(left.shortcut) ?? left.shortcut.key;
  const rKey = encodeKeybindingShortcut(right.shortcut) ?? right.shortcut.key;
  const lWhen = left.whenAst ? encodeKeybindingWhenAst(left.whenAst) : null;
  const rWhen = right.whenAst ? encodeKeybindingWhenAst(right.whenAst) : null;
  return left.command === right.command && lKey === rKey && lWhen === rWhen;
}

function applyHubProviderInstanceMutation(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
): ServerSettings {
  const providerInstances = { ...settings.providerInstances };
  if (mutation.operation === "upsert" || mutation.operation === "create") {
    providerInstances[mutation.instanceId] = mutation.instance;
  } else {
    delete providerInstances[mutation.instanceId];
  }
  return { ...settings, providerInstances };
}

function matchesUsageModelFilter(
  provider: string,
  model: string,
  filter: {
    readonly include?: ReadonlyArray<{ readonly provider?: string; readonly model?: string }>;
    readonly exclude?: ReadonlyArray<{ readonly provider?: string; readonly model?: string }>;
  } | null,
): boolean {
  if (!filter) return true;
  const matchesSelector = (sel: { readonly provider?: string; readonly model?: string }) => {
    if (sel.provider && sel.provider !== provider) return false;
    if (sel.model && sel.model !== model) return false;
    return true;
  };
  if (filter.include && filter.include.length > 0 && !filter.include.some(matchesSelector)) {
    return false;
  }
  if (filter.exclude && filter.exclude.length > 0 && filter.exclude.some(matchesSelector)) {
    return false;
  }
  return true;
}

type HubMetaRow = {
  [key: string]: SqlStorageValue;
  readonly environment_id: string;
  readonly shell_seq: number;
  readonly cached_server_config_json: string | null;
  readonly cached_server_config_version: string | null;
  readonly cached_settings_json: string | null;
  readonly keybindings_json: string | null;
  readonly owner_org_id: string | null;
  readonly owner_user_id: string | null;
  readonly broker_origin: string | null;
  readonly updated_at: number;
};

type HubAttachmentRow = {
  [key: string]: SqlStorageValue;
  readonly attachment_id: string;
  readonly uuid: string | null;
  readonly thread_id: string | null;
  readonly r2_key: string;
  readonly file_name: string;
  readonly mime_type: string;
  readonly size_bytes: number;
  readonly ext: string;
  readonly kind: string;
  readonly created_at: number;
  readonly uploaded_at: number | null;
  readonly deleted_at: number | null;
};

type ScheduledTaskRow = {
  [key: string]: SqlStorageValue;
  readonly id: string;
  readonly task_json: string;
  readonly enabled: number;
  readonly next_run_at: number | null;
  readonly updated_at: number;
};

type ThreadRegistryRow = {
  [key: string]: SqlStorageValue;
  readonly thread_id: string;
  readonly project_id: string;
  readonly sandbox_id: string;
  readonly shell_json: string | null;
  readonly parent_thread_id: string | null;
  readonly root_thread_id: string | null;
  readonly prewarmed_only: number;
  readonly archived_at: number | null;
  readonly search_text: string | null;
  readonly usage_json: string | null;
  readonly usage_tz: string | null;
  readonly pending_org_ops_json: string | null;
  readonly deleted_at: number | null;
  readonly created_at: number;
  readonly updated_at: number;
};

type DistributedTaskRow = {
  [key: string]: SqlStorageValue;
  readonly child_thread_id: string;
  readonly parent_thread_id: string;
  readonly parent_run_id: string | null;
  readonly task_id: string | null;
  readonly child_run_id: string | null;
  readonly client_request_id: string | null;
  readonly status: string;
  readonly summary: string | null;
  readonly executed_model: string | null;
  readonly settled_delivered: number;
  readonly created_at: number;
  readonly updated_at: number;
};

interface RpcRequestFrame {
  readonly _tag: "Request";
  readonly id: string | number;
  readonly tag: string;
  readonly payload: unknown;
  readonly headers?: ReadonlyArray<[string, string]>;
  readonly isNotification?: true;
  readonly discard?: true;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly sampled?: boolean;
}

interface ClientConnection {
  readonly ws: WebSocket;
  readonly orgId: string;
  readonly userId: string;
  readonly orgName: string;
  readonly sessionId: string;
  readonly brokerOrigin: string;
  readonly overrideEnvironmentId: string | null;
  displayName: string;
  readonly githubLogin: string;
  avatarUrl: string | null;
  readonly roles: ReadonlyArray<string>;
  readonly permissions: ReadonlyArray<string>;
  foreignScope: ForeignClientScope | null;
  readonly frameParts: boolean;
  pendingPart: string;
  activeThreadId: string | null;
  activeProjectId: string | null;
  activeForeignUpstreamKey: string | null;
  readonly shellSubReqIds: Set<string | number>;
  readonly configSubReqIds: Set<string | number>;
  readonly scheduledTaskSubReqIds: Set<string | number>;
  readonly previewSubReqIds: Set<string | number>;
  readonly authAccessSubReqIds: Set<string | number>;
  readonly failedReqErrors?: Map<string | number, string>;
  readonly clientToUpstream: Map<
    string | number,
    { sandboxId: string; upstreamId: number; conn: UpstreamConnection }
  >;
}

interface UpstreamConnection {
  readonly sandboxId: string;
  readonly ws: WebSocket;
  readonly isForeign?: boolean;
  readonly foreignThreadId?: string;
  ready: Promise<void>;
  closed: boolean;
  pendingPart: string;
  previewSubUpstreamId: number | null;
  readonly upstreamToClient: Map<
    number,
    {
      readonly client: ClientConnection;
      readonly clientReqId: string | number;
      readonly tag: string;
      readonly threadId: string | null;
      readonly onSuccess?: (value: unknown) => void;
    }
  >;
}

function splitFrame(frame: string): ReadonlyArray<string> {
  if (frame.length * 3 <= SOCKET_FRAME_PART_BYTES) return [frame];
  const parts: Array<string> = [];
  let start = 0;
  let bytes = PART_PREFIX.length;
  for (let i = 0; i < frame.length;) {
    const code = frame.charCodeAt(i);
    const pair = code >= 0xd800 && code <= 0xdbff && i + 1 < frame.length;
    const size = pair ? 4 : code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    if (bytes + size > SOCKET_FRAME_PART_BYTES) {
      parts.push(PART_PREFIX + frame.slice(start, i));
      start = i;
      bytes = PART_PREFIX.length;
    }
    bytes += size;
    i += pair ? 2 : 1;
  }
  parts.push(frame.slice(start));
  return parts;
}

function sendUpstreamJsonFrame(ws: WebSocket, message: unknown): void {
  if (ws.readyState !== 1) {
    throw new Error("Upstream WebSocket is not open");
  }
  const serialized = JSON.stringify(message);
  for (const part of splitFrame(serialized)) {
    ws.send(part);
  }
}

function sendJsonFrame(client: ClientConnection, message: unknown): void {
  if (client.ws.readyState !== 1) return;
  const serialized = JSON.stringify(message);
  if (!client.frameParts) {
    client.ws.send(serialized);
    return;
  }
  for (const part of splitFrame(serialized)) {
    client.ws.send(part);
  }
}

function sendRpcSuccess(
  client: ClientConnection,
  requestId: string | number,
  value: unknown,
): void {
  sendJsonFrame(client, {
    _tag: "Exit",
    requestId,
    exit: { _tag: "Success", value: value === undefined ? null : value },
  });
}

function sendRpcChunk(
  client: ClientConnection,
  requestId: string | number,
  values: ReadonlyArray<unknown>,
): void {
  if (values.length === 0) return;
  sendJsonFrame(client, { _tag: "Chunk", requestId, values });
}

function sendRpcFailure(
  client: ClientConnection,
  requestId: string | number,
  message: string,
): void {
  client.failedReqErrors?.set(requestId, message);
  sendJsonFrame(client, {
    _tag: "Exit",
    requestId,
    exit: {
      _tag: "Failure",
      cause: [{ _tag: "Die", defect: { message } }],
    },
  });
}

function parseProjectScripts(scriptsJson: string): ReadonlyArray<unknown> {
  try {
    const parsed = JSON.parse(scriptsJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseProjectMetadata(metadataJson?: string): Record<string, unknown> {
  if (!metadataJson) return {};
  try {
    const parsed = JSON.parse(metadataJson);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function projectToShell(project: StoredOrgProject): Record<string, unknown> {
  const repoFullName = project.repoFullName;
  const meta = parseProjectMetadata(project.metadataJson);
  const repositoryIdentity = repoFullName
    ? {
        canonicalKey: `github.com/${repoFullName.toLowerCase()}`,
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: `https://github.com/${repoFullName}.git`,
        },
        webUrl: `https://github.com/${repoFullName}`,
        rootPath: project.workspaceRoot,
        displayName: repoFullName,
        provider: "github",
        owner: repoFullName.split("/")[0] ?? "",
        name: repoFullName.split("/")[1] ?? project.title,
      }
    : null;
  return {
    id: project.id,
    title: project.title,
    workspaceRoot: project.workspaceRoot,
    repositoryIdentity,
    defaultModelSelection: meta.defaultModelSelection ?? null,
    ...(meta.autoPull !== undefined ? { autoPull: meta.autoPull } : {}),
    ...(meta.projectIcon !== undefined ? { projectIcon: meta.projectIcon } : {}),
    ...(meta.faviconPath !== undefined ? { faviconPath: meta.faviconPath } : {}),
    ...(meta.defaultThreadEnvMode !== undefined
      ? { defaultThreadEnvMode: meta.defaultThreadEnvMode }
      : {}),
    ...(meta.pinnedAt !== undefined ? { pinnedAt: meta.pinnedAt } : {}),
    ...(meta.archivedAt !== undefined ? { archivedAt: meta.archivedAt } : {}),
    ...(Array.isArray(meta.trackedFolders) ? { trackedFolders: meta.trackedFolders } : {}),
    scripts: parseProjectScripts(project.scriptsJson),
    createdAt: new Date(project.createdAt).toISOString(),
    updatedAt: new Date(project.updatedAt).toISOString(),
    deletedAt: project.deletedAt ? new Date(project.deletedAt).toISOString() : null,
  };
}

function extractStringField(obj: unknown, key: string): string | null {
  if (!obj || typeof obj !== "object") return null;
  const val = (obj as Record<string, unknown>)[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

/**
 * Per-(org, user) SQLite edge control plane and Effect-RPC WebSocket multiplexer.
 * Serves sidebar/shell RPCs with zero containers and routes thread RPCs to per-thread `SandboxVmDO`s.
 */
const decodePersistentThreadIdentityOption = Schema.decodeUnknownOption(PersistentThreadIdentity);
const decodePersistentThreadIdentityPatchOption = Schema.decodeUnknownOption(
  PersistentThreadIdentityPatch,
);

function resolveHubPersistentIdentity(
  current: unknown,
  payload: Record<string, unknown>,
):
  | { readonly ok: true; readonly identity: PersistentThreadIdentity | null }
  | { readonly ok: false } {
  const existing = decodePersistentThreadIdentityOption(current);
  const existingValue = existing._tag === "Some" ? existing.value : null;
  if ("persistentIdentity" in payload && payload.persistentIdentity !== undefined) {
    if (payload.persistentIdentity === null) return { ok: true, identity: null };
    const decoded = decodePersistentThreadIdentityOption(payload.persistentIdentity);
    return decoded._tag === "Some" ? { ok: true, identity: decoded.value } : { ok: false };
  }
  if ("patch" in payload && payload.patch !== undefined) {
    const decodedPatch = decodePersistentThreadIdentityPatchOption(payload.patch);
    if (decodedPatch._tag === "None") return { ok: false };
    const identity = patchPersistentThreadIdentity(existingValue, decodedPatch.value);
    return identity === undefined ? { ok: false } : { ok: true, identity };
  }
  return { ok: false };
}

function syncHubShellRename(shell: Record<string, unknown>, rawTitle: unknown): void {
  if (typeof rawTitle !== "string" || !rawTitle.trim()) return;
  const trimmed = rawTitle.trim();
  shell.title = trimmed;
  const existing = decodePersistentThreadIdentityOption(shell.persistentIdentity);
  if (existing._tag === "Some") {
    const syncedName = trimmed.slice(0, 80) || existing.value.name;
    shell.persistentIdentity = { ...existing.value, name: syncedName };
  }
}

export class WorkspaceHubDO extends DurableObject<AppEnv> {
  private readonly clients = new Set<ClientConnection>();
  private readonly upstreams = new Map<string, UpstreamConnection>();
  private readonly upstreamOpenPromises = new Map<string, Promise<UpstreamConnection>>();
  private readonly readyPromises = new Map<string, Promise<void>>();
  private readonly inFlightDelegates = new Map<
    string,
    Promise<{
      readonly environmentId: string;
      readonly childThreadId: string;
      readonly runId: string | null;
      readonly modelSelection: unknown;
      readonly label: string;
      readonly title: string;
    }>
  >();
  private readonly lastHeartbeatBySandbox = new Map<string, number>();
  private readonly forkSnapshotValid = new Set<string>();
  private readonly repairingThreads = new Set<string>();
  private readonly sharedThreadIds = new Set<string>();
  private sharedThreadIdsLoaded = false;
  private readonly foreignThreadOwnerByThreadId = new Map<string, string>();
  private readonly assetRouteByKey = new Map<
    string,
    { readonly threadId: string; readonly sandboxId: string }
  >();
  private nextUpstreamReqId = 1;
  private authAccessRev = 1;
  private configBootstrapPromise: Promise<unknown> | null = null;

  private rememberAssetRoute(key: string, target: { threadId: string; sandboxId: string }): void {
    if (!key) return;
    if (this.assetRouteByKey.size >= 1000) {
      const oldest = this.assetRouteByKey.keys().next().value;
      if (oldest) this.assetRouteByKey.delete(oldest);
    }
    this.assetRouteByKey.set(key, target);
  }

  /** OrgDO owns project metadata for the shell, so edits applied in a thread container are copied back. */
  private async persistProjectEdit(orgId: string, project: Record<string, unknown>): Promise<void> {
    const projectId = extractStringField(project, "id");
    if (!projectId || project.deletedAt || !Array.isArray(project.scripts)) return;
    const title = extractStringField(project, "title");
    const updated = await orgStub(this.env, orgId).updateProject({
      projectId,
      ...(title ? { title } : {}),
      scriptsJson: JSON.stringify(project.scripts),
    });
    if (updated) await this.notifyProjectAdded(updated);
  }

  private captureRpcExit(
    client: ClientConnection,
    tag: string,
    sandboxId: string,
    threadId: string | null,
    exitValue: unknown,
  ): void {
    if (!exitValue || typeof exitValue !== "object") return;
    const obj = exitValue as Record<string, unknown>;
    if (tag === WS_METHODS.projectsMutate) {
      this.ctx.waitUntil(
        this.persistProjectEdit(client.orgId, obj).catch((err) => {
          console.warn(
            "[WorkspaceHubDO] persistProjectEdit failed:",
            err instanceof Error ? err.message : String(err),
          );
        }),
      );
      return;
    }
    const effectiveThreadId = threadId ?? "asset";
    if (tag === WS_METHODS.assetsCreateUrl || tag === WS_METHODS.attachmentsCreateUploadUrl) {
      const urlStr =
        typeof obj.relativeUrl === "string"
          ? obj.relativeUrl
          : typeof obj.uploadUrl === "string"
            ? obj.uploadUrl
            : null;
      if (urlStr) {
        const m = /^\/api\/(?:assets|attachments\/upload)\/([^/?#]+)/.exec(urlStr);
        if (m?.[1]) {
          const token = decodeURIComponent(m[1]);
          const dotIdx = token.indexOf(".");
          const payloadPart = (dotIdx > 0 ? token.slice(0, dotIdx) : token).slice(0, 96);
          this.rememberAssetRoute(`tok:${payloadPart}`, { threadId: effectiveThreadId, sandboxId });
        }
      }
      if (typeof obj.attachmentId === "string" && obj.attachmentId.trim()) {
        this.rememberAssetRoute(`att:${obj.attachmentId.trim()}`, {
          threadId: effectiveThreadId,
          sandboxId,
        });
      }
    }
    if (tag === ORCHESTRATION_V2_WS_METHODS.launchThread) {
      const returnedThread =
        obj.thread && typeof obj.thread === "object"
          ? (obj.thread as Record<string, unknown>)
          : null;
      const returnedId =
        extractStringField(obj, "threadId") ?? extractStringField(returnedThread, "id");
      const returnedProjectId =
        extractStringField(obj, "projectId") ?? extractStringField(returnedThread, "projectId");
      if (returnedId && returnedId !== threadId) {
        const now = Date.now();
        this.ctx.storage.sql.exec(
          `INSERT INTO thread_registry (
             thread_id, project_id, sandbox_id, prewarmed_only, created_at, updated_at
           ) VALUES (?, ?, ?, 0, ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET
             sandbox_id = excluded.sandbox_id,
             prewarmed_only = 0,
             updated_at = excluded.updated_at`,
          returnedId,
          returnedProjectId ?? "unknown",
          sandboxId,
          now,
          now,
        );
      }
      const projection =
        obj.projection && typeof obj.projection === "object"
          ? (obj.projection as Record<string, unknown>)
          : null;
      if (projection) {
        this.aliasPromotedAttachmentsFromProjection(returnedId ?? effectiveThreadId, projection);
      }
    }
  }

  /** Links newly promoted `<threadId>-<uuid>` IDs back to their uploaded R2 object so sleeping threads still serve assets directly from R2. */
  private aliasPromotedAttachmentsFromProjection(
    threadId: string,
    projection: Record<string, unknown>,
  ): void {
    const containers: Array<unknown> = [];
    if (Array.isArray(projection.messages)) containers.push(...projection.messages);
    if (Array.isArray(projection.turnItems)) containers.push(...projection.turnItems);
    if (Array.isArray(projection.visibleTurnItems)) {
      for (const entry of projection.visibleTurnItems) {
        if (entry && typeof entry === "object") {
          const rec = entry as Record<string, unknown>;
          if (rec.item && typeof rec.item === "object") {
            containers.push(rec.item);
          } else {
            containers.push(rec);
          }
        }
      }
    }
    const now = Date.now();
    for (const msg of containers) {
      if (!msg || typeof msg !== "object") continue;
      const attachments = Array.isArray((msg as Record<string, unknown>).attachments)
        ? ((msg as Record<string, unknown>).attachments as Array<unknown>)
        : [];
      for (const raw of attachments) {
        if (!raw || typeof raw !== "object") continue;
        const att = raw as Record<string, unknown>;
        const promotedId = extractStringField(att, "id");
        if (!promotedId) continue;
        const already = this.ctx.storage.sql
          .exec<{ attachment_id: string }>(
            `SELECT attachment_id FROM hub_attachments WHERE attachment_id = ? LIMIT 1`,
            promotedId,
          )
          .toArray()[0];
        if (already) continue;
        const promotedUuid = parseAttachmentUuidFromId(promotedId);
        // Only alias by exact cryptographic attachment UUID — never guess by filename/size.
        const source = promotedUuid
          ? (this.ctx.storage.sql
              .exec<HubAttachmentRow>(
                `SELECT * FROM hub_attachments
                 WHERE deleted_at IS NULL AND uploaded_at IS NOT NULL AND uuid = ?
                 ORDER BY uploaded_at DESC LIMIT 1`,
                promotedUuid,
              )
              .toArray()[0] ?? null)
          : null;
        if (!source) continue;
        this.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO hub_attachments (
             attachment_id, uuid, thread_id, r2_key, file_name, mime_type, size_bytes, ext, kind, created_at, uploaded_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          promotedId,
          promotedUuid,
          threadId,
          source.r2_key,
          source.file_name,
          source.mime_type,
          source.size_bytes,
          source.ext,
          source.kind,
          now,
          now,
        );
      }
    }
  }

  private recordActivity(input: {
    readonly level: LogLevel;
    readonly event: string;
    readonly ok: boolean;
    readonly orgId?: string | null;
    readonly userId?: string | null;
    readonly sessionId?: string | null;
    readonly threadId?: string | null;
    readonly projectId?: string | null;
    readonly sandboxId?: string | null;
    readonly rpcMethod?: string | null;
    readonly commandType?: string | null;
    readonly durationMs?: number | null;
    readonly error?: string | null;
    readonly detail?: Record<string, unknown> | null;
    readonly emitToConsole?: boolean;
  }): void {
    const ts = Date.now();
    const durationMs =
      typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
        ? Math.max(0, Math.round(input.durationMs))
        : null;
    const errorText = input.error ? truncateText(input.error, 1500) : null;
    const detailJson = input.detail ? truncateText(JSON.stringify(input.detail), 1500) : null;
    try {
      this.ctx.storage.sql.exec(
        `INSERT INTO hub_activity_log (
           ts, level, event, ok, thread_id, project_id, sandbox_id, rpc_method, command_type, duration_ms, error, detail_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ts,
        input.level,
        input.event,
        input.ok ? 1 : 0,
        input.threadId ?? null,
        input.projectId ?? null,
        input.sandboxId ?? null,
        input.rpcMethod ?? null,
        input.commandType ?? null,
        durationMs,
        errorText,
        detailJson,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM hub_activity_log WHERE id <= (SELECT MAX(id) - 500 FROM hub_activity_log)`,
      );
    } catch {
      // ignore activity ring-buffer write errors
    }
    if (input.emitToConsole !== false) {
      emitLog(input.level, input.event, {
        orgId: input.orgId ?? this.readMeta().owner_org_id,
        userId: input.userId ?? this.readMeta().owner_user_id,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ok: input.ok,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.sandboxId ? { sandboxId: input.sandboxId } : {}),
        ...(input.rpcMethod ? { rpcMethod: input.rpcMethod } : {}),
        ...(input.commandType ? { commandType: input.commandType } : {}),
        ...(durationMs !== null ? { durationMs } : {}),
        ...(errorText ? { error: errorText } : {}),
        ...(input.detail ? { detail: input.detail } : {}),
      });
    }
  }

  async recordExternalActivity(entry: {
    readonly level: LogLevel;
    readonly event: string;
    readonly ok: boolean;
    readonly threadId?: string | null;
    readonly projectId?: string | null;
    readonly sandboxId?: string | null;
    readonly rpcMethod?: string | null;
    readonly commandType?: string | null;
    readonly durationMs?: number | null;
    readonly error?: string | null;
    readonly detailJson?: string | null;
  }): Promise<void> {
    let detail: Record<string, unknown> | null = null;
    if (entry.detailJson) {
      try {
        detail = JSON.parse(entry.detailJson) as Record<string, unknown>;
      } catch {
        detail = { raw: entry.detailJson };
      }
    }
    this.recordActivity({
      ...entry,
      detail,
      emitToConsole: false,
    });
  }

  async listActivityLog(options?: {
    readonly limit?: number;
    readonly errorsOnly?: boolean;
    readonly threadId?: string | null;
  }): Promise<Array<HubActivityEntry>> {
    const limit = Math.max(1, Math.min(500, Math.round(options?.limit ?? 100)));
    const clauses: Array<string> = [];
    const params: Array<string | number> = [];
    if (options?.errorsOnly) {
      clauses.push(`(ok = 0 OR level = 'error' OR level = 'warn')`);
    }
    if (options?.threadId) {
      clauses.push(`thread_id = ?`);
      params.push(options.threadId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(limit);
    const rows = this.ctx.storage.sql
      .exec<{
        id: number;
        ts: number;
        level: LogLevel;
        event: string;
        ok: number;
        thread_id: string | null;
        project_id: string | null;
        sandbox_id: string | null;
        rpc_method: string | null;
        command_type: string | null;
        duration_ms: number | null;
        error: string | null;
        detail_json: string | null;
      }>(`SELECT * FROM hub_activity_log ${where} ORDER BY id DESC LIMIT ?`, ...params)
      .toArray();
    return rows.map((row) => ({
      id: row.id,
      ts: row.ts,
      level: row.level,
      event: row.event,
      ok: row.ok === 1,
      threadId: row.thread_id,
      projectId: row.project_id,
      sandboxId: row.sandbox_id,
      rpcMethod: row.rpc_method,
      commandType: row.command_type,
      durationMs: row.duration_ms,
      error: row.error,
      detailJson: row.detail_json,
    }));
  }

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      runSqlMigrations(this.ctx.storage.sql, MIGRATIONS);
    });
  }

  private readMeta(): HubMetaRow {
    const existing = this.ctx.storage.sql
      .exec<HubMetaRow>("SELECT * FROM hub_meta WHERE id = 'primary'")
      .toArray()[0];
    if (existing) return existing;
    const now = Date.now();
    const environmentId = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      `INSERT INTO hub_meta (id, environment_id, shell_seq, updated_at) VALUES ('primary', ?, 1, ?)`,
      environmentId,
      now,
    );
    return {
      environment_id: environmentId,
      shell_seq: 1,
      cached_server_config_json: null,
      cached_server_config_version: null,
      cached_settings_json: null,
      keybindings_json: null,
      owner_org_id: null,
      owner_user_id: null,
      broker_origin: null,
      updated_at: now,
    };
  }

  private bumpShellSeq(): number {
    const meta = this.readMeta();
    const next = meta.shell_seq + 1;
    this.ctx.storage.sql.exec(
      `UPDATE hub_meta SET shell_seq = ?, updated_at = ? WHERE id = 'primary'`,
      next,
      Date.now(),
    );
    return next;
  }

  private getThreadRow(threadId: string): ThreadRegistryRow | null {
    return (
      this.ctx.storage.sql
        .exec<ThreadRegistryRow>("SELECT * FROM thread_registry WHERE thread_id = ?", threadId)
        .toArray()[0] ?? null
    );
  }

  private listActiveThreadRows(): ReadonlyArray<ThreadRegistryRow> {
    return this.ctx.storage.sql
      .exec<ThreadRegistryRow>(
        `SELECT * FROM thread_registry
         WHERE deleted_at IS NULL AND archived_at IS NULL AND prewarmed_only = 0 AND shell_json IS NOT NULL
           AND thread_id != ?
         ORDER BY updated_at DESC`,
        MINI_ORB_THREAD_ID,
      )
      .toArray();
  }

  private listArchivedThreadRows(): ReadonlyArray<ThreadRegistryRow> {
    return this.ctx.storage.sql
      .exec<ThreadRegistryRow>(
        `SELECT * FROM thread_registry
         WHERE deleted_at IS NULL AND archived_at IS NOT NULL AND prewarmed_only = 0 AND shell_json IS NOT NULL
           AND thread_id != ?
         ORDER BY updated_at DESC`,
        MINI_ORB_THREAD_ID,
      )
      .toArray();
  }

  private buildEnvironmentDescriptor(
    orgName: string,
    overrideEnvironmentId?: string | null,
  ): Record<string, unknown> {
    const meta = this.readMeta();
    const appName = this.env.APP_DISPLAY_NAME ?? "dockyard 7";
    return encodeDescriptor({
      environmentId: (overrideEnvironmentId ||
        meta.environment_id) as ExecutionEnvironmentDescriptor["environmentId"],
      label: orgName ? `${appName} · ${orgName}` : appName,
      platform: { os: "linux", arch: "x64", machine: "cloud" },
      serverVersion: "0.1.12-dockyard7",
      orchestrationProtocolVersion: 2,
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        accessTokenRenewal: true,
        attachmentUploads: true,
      },
    }) as Record<string, unknown>;
  }

  private customizeServerConfigForClient(
    config: Record<string, unknown>,
    client: Pick<ClientConnection, "orgName" | "overrideEnvironmentId">,
  ): Record<string, unknown> {
    const envObj =
      config.environment && typeof config.environment === "object"
        ? (config.environment as Record<string, unknown>)
        : null;
    if (!envObj) return config;
    const appName = this.env.APP_DISPLAY_NAME ?? "dockyard 7";
    const label = client.orgName ? `${appName} · ${client.orgName}` : appName;
    const environmentId = client.overrideEnvironmentId ?? envObj.environmentId;
    return {
      ...config,
      // Always stamp fresh edge wall-clock time so cached configs never skew client timers.
      serverTime: new Date().toISOString(),
      environment: {
        ...envObj,
        environmentId,
        label,
      },
    };
  }

  private async buildAuthAccessSnapshotForClient(
    client: Pick<ClientConnection, "userId" | "orgId" | "sessionId">,
  ): Promise<Record<string, unknown>> {
    const raw = await orgStub(this.env, client.orgId).listAuthAccess(client.userId);
    const connectedSessionIds = new Set<string>();
    for (const active of this.clients) {
      if (active.ws.readyState === 1 && active.sessionId) {
        connectedSessionIds.add(active.sessionId);
      }
    }
    const pairingLinks = raw.pairingLinks.map((link) => ({
      id: link.id,
      ...authScopeResponse(link.scopes as ReadonlyArray<AuthEnvironmentScope>),
      subject: link.githubLogin || link.userId,
      ...(link.label ? { label: link.label } : {}),
      createdAt: new Date(link.createdAt).toISOString(),
      expiresAt: new Date(link.expiresAt).toISOString(),
    }));
    const clientSessions = raw.clientSessions.map((sess) => ({
      sessionId: sess.sessionId,
      subject: sess.userId,
      ...authScopeResponse(sess.scopes as ReadonlyArray<AuthEnvironmentScope>),
      method: sess.method,
      client: {
        ...(sess.clientLabel ? { label: sess.clientLabel } : {}),
        ...(sess.userAgent ? { userAgent: sess.userAgent } : {}),
        deviceType: sess.clientDeviceType,
        ...(sess.clientOs ? { os: sess.clientOs } : {}),
        ...(sess.clientBrowser ? { browser: sess.clientBrowser } : {}),
      },
      issuedAt: new Date(sess.issuedAt).toISOString(),
      expiresAt: new Date(sess.expiresAt).toISOString(),
      lastConnectedAt: sess.lastConnectedAt ? new Date(sess.lastConnectedAt).toISOString() : null,
      connected: connectedSessionIds.has(sess.sessionId),
      current: sess.sessionId === client.sessionId,
    }));
    return {
      pairingLinks,
      clientSessions,
      connectDevices: [],
    };
  }

  async notifyAuthAccessChanged(): Promise<void> {
    const subscribers = [...this.clients].filter(
      (c) => c.ws.readyState === 1 && c.authAccessSubReqIds.size > 0,
    );
    if (subscribers.length === 0) return;
    const revision = ++this.authAccessRev;
    for (const client of subscribers) {
      const payload = await this.buildAuthAccessSnapshotForClient(client).catch(() => null);
      if (!payload) continue;
      for (const reqId of client.authAccessSubReqIds) {
        sendRpcChunk(client, reqId, [{ version: 1, revision, type: "snapshot", payload }]);
      }
    }
  }

  private async buildShellSnapshot(
    orgId: string,
    userId?: string,
  ): Promise<Record<string, unknown>> {
    await syncHotbedProjectsForOrg(this.env, orgId);
    const effectiveUserId = userId || this.readMeta().owner_user_id || "";
    const [orgProjects, visibleShared] = await Promise.all([
      orgStub(this.env, orgId).listProjects(false),
      orgId && effectiveUserId
        ? orgStub(this.env, orgId)
            .listVisibleSharedThreads(effectiveUserId)
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    // Capture sequence and thread rows synchronously after the async OrgDO calls so they stay consistent.
    const meta = this.readMeta();
    const projects = orgProjects.map(projectToShell);
    const threads: Array<Record<string, unknown>> = [];
    const ownThreadIds = new Set<string>();
    for (const row of this.listActiveThreadRows()) {
      if (!row.shell_json) continue;
      try {
        const parsed = JSON.parse(row.shell_json) as Record<string, unknown>;
        threads.push(parsed);
        ownThreadIds.add(row.thread_id);
      } catch {
        // ignore malformed row
      }
    }
    const archivedThreads: Array<Record<string, unknown>> = [];
    for (const row of this.listArchivedThreadRows()) {
      if (!row.shell_json) continue;
      try {
        const parsed = JSON.parse(row.shell_json) as Record<string, unknown>;
        archivedThreads.push(parsed);
        ownThreadIds.add(row.thread_id);
      } catch {
        // ignore malformed row
      }
    }
    for (const shared of visibleShared) {
      if (shared.ownerUserId === effectiveUserId) {
        this.sharedThreadIds.add(shared.threadId);
        continue;
      }
      if (ownThreadIds.has(shared.threadId)) continue;
      this.foreignThreadOwnerByThreadId.set(shared.threadId, shared.ownerUserId);
      let shell: Record<string, unknown> | null = null;
      if (shared.shellJson) {
        try {
          const parsed = JSON.parse(shared.shellJson) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && typeof parsed.id === "string") {
            shell = parsed;
          }
        } catch {
          shell = null;
        }
      }
      const resolvedShell =
        shell ??
        synthesizeSharedThreadShell({
          threadId: shared.threadId,
          projectId: shared.projectId,
          title: shared.title,
          branch: shared.branch,
          liveStatus: shared.liveStatus,
          updatedAt: shared.updatedAt,
        });
      if (resolvedShell.archivedAt !== null && resolvedShell.archivedAt !== undefined) {
        archivedThreads.push(resolvedShell);
      } else {
        threads.push(resolvedShell);
      }
    }
    return {
      schemaVersion: 2,
      snapshotSequence: meta.shell_seq,
      projects,
      threads,
      archivedThreads,
    };
  }

  private async isThreadSharedByOwner(
    orgId: string,
    ownerUserId: string,
    threadId: string,
  ): Promise<boolean> {
    if (!orgId || !ownerUserId || !threadId) return false;
    if (!this.sharedThreadIdsLoaded) {
      const ids = await orgStub(this.env, orgId)
        .listSharedThreadIdsForOwner(ownerUserId)
        .catch(() => null);
      if (ids !== null) {
        this.sharedThreadIds.clear();
        for (const tid of ids) this.sharedThreadIds.add(tid);
        this.sharedThreadIdsLoaded = true;
      }
    }
    return this.sharedThreadIds.has(threadId);
  }

  private async syncSharedThreadShellAndFanOut(input: {
    readonly orgId: string;
    readonly ownerUserId: string;
    readonly threadId: string;
    readonly shell: Record<string, unknown>;
    readonly sandboxId: string;
    readonly projectId: string;
  }): Promise<void> {
    const org = orgStub(this.env, input.orgId);
    const title = extractStringField(input.shell, "title");
    const updated = await org.updateSharedThreadLiveState({
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      ...(title ? { title } : {}),
      branch: extractStringField(input.shell, "branch"),
      liveStatus: extractStringField(input.shell, "status") ?? "idle",
      shellJson: JSON.stringify(input.shell),
      projectId: input.projectId,
      sandboxId: input.sandboxId,
    });
    if (!updated) {
      this.sharedThreadIds.delete(input.threadId);
      return;
    }
    const audience = await org.listSharedThreadAudienceUserIds(input.threadId).catch(() => []);
    if (audience.length === 0) return;
    await Promise.allSettled(
      audience.map((uid) =>
        workspaceHubStub(this.env, hubIdForUserOrg(input.orgId, uid)).notifySharedThreadUpdated(
          input.shell,
        ),
      ),
    );
  }

  private async handleSharedThreadDeleted(
    orgId: string,
    ownerUserId: string,
    threadId: string,
  ): Promise<void> {
    if (!orgId || !ownerUserId || !threadId) return;
    const isShared = await this.isThreadSharedByOwner(orgId, ownerUserId, threadId);
    if (!isShared) return;
    const org = orgStub(this.env, orgId);
    const audience = await org.listSharedThreadAudienceUserIds(threadId).catch(() => []);
    await org.unshareThread(threadId, ownerUserId).catch(() => {});
    this.sharedThreadIds.delete(threadId);
    await this.enforceForeignAccessForThread(threadId).catch(() => {});
    if (audience.length > 0) {
      await Promise.allSettled(
        audience.map((uid) =>
          workspaceHubStub(this.env, hubIdForUserOrg(orgId, uid)).notifySharedThreadRemoved(
            threadId,
          ),
        ),
      );
    }
  }

  async notifySharedThreadUpdated(shell: Record<string, unknown>): Promise<void> {
    if (this.clients.size === 0) return;
    const sequence = this.bumpShellSeq();
    this.broadcastShellItem({
      kind: "thread.updated",
      sequence,
      location: shell.archivedAt ? "archived" : "active",
      thread: shell,
    });
  }

  async notifySharedThreadRemoved(threadId: string): Promise<void> {
    this.foreignThreadOwnerByThreadId.delete(threadId);
    for (const [key, conn] of this.upstreams) {
      if (conn.isForeign && conn.foreignThreadId === threadId) {
        this.closeUpstreamConnection(key, conn, 4003, "Shared thread access removed");
      }
    }
    for (const client of this.clients) {
      if (
        !client.foreignScope &&
        client.activeThreadId === threadId &&
        !this.getThreadRow(threadId)
      ) {
        client.activeThreadId = null;
        client.activeForeignUpstreamKey = null;
      }
    }
    if (this.clients.size === 0) return;
    const sequence = this.bumpShellSeq();
    this.broadcastShellItem({
      kind: "thread.removed",
      sequence,
      location: "active",
      threadId,
    });
  }

  async enforceForeignAccessForThread(threadId: string): Promise<void> {
    const meta = this.readMeta();
    const orgId = meta.owner_org_id;
    if (orgId && meta.owner_user_id) {
      const access = await orgStub(this.env, orgId)
        .getThreadAccess(threadId, meta.owner_user_id)
        .catch(() => null);
      if (access && access.role === "owner") {
        this.sharedThreadIds.add(threadId);
      } else {
        this.sharedThreadIds.delete(threadId);
      }
    }
    for (const client of Array.from(this.clients)) {
      if (!client.foreignScope || client.foreignScope.threadId !== threadId) continue;
      const access = await orgStub(this.env, client.orgId)
        .getThreadAccess(threadId, client.foreignScope.principalUserId)
        .catch(() => null);
      if (!access || (access.role !== "view" && access.role !== "collaborate")) {
        try {
          client.ws.close(4003, "Access revoked");
        } catch {
          // ignore
        }
      } else if (access.role !== client.foreignScope.role) {
        client.foreignScope.role = access.role;
      }
    }
  }

  async enforceForeignAccessForUser(targetUserId: string): Promise<void> {
    if (!targetUserId) return;
    for (const client of Array.from(this.clients)) {
      if (!client.foreignScope || client.foreignScope.principalUserId !== targetUserId) continue;
      const access = await orgStub(this.env, client.orgId)
        .getThreadAccess(client.foreignScope.threadId, targetUserId)
        .catch(() => null);
      if (!access || (access.role !== "view" && access.role !== "collaborate")) {
        try {
          client.ws.close(4003, "Access revoked");
        } catch {
          // ignore
        }
      } else if (access.role !== client.foreignScope.role) {
        client.foreignScope.role = access.role;
      }
    }
  }

  async exportThreadShellForSharing(threadId: string): Promise<{
    readonly threadId: string;
    readonly sandboxId: string;
    readonly projectId: string;
    readonly title: string;
    readonly branch: string | null;
    readonly liveStatus: string;
    readonly shellJson: string | null;
  } | null> {
    const row = this.getThreadRow(threadId);
    if (!row || row.deleted_at !== null) return null;
    let shell: Record<string, unknown> | null = null;
    if (row.shell_json) {
      try {
        shell = JSON.parse(row.shell_json) as Record<string, unknown>;
      } catch {
        shell = null;
      }
    }
    return {
      threadId: row.thread_id,
      sandboxId: row.sandbox_id,
      projectId: row.project_id,
      title: extractStringField(shell, "title") ?? "Shared thread",
      branch: extractStringField(shell, "branch"),
      liveStatus: extractStringField(shell, "status") ?? "idle",
      shellJson: row.shell_json,
    };
  }

  async updateClientProfile(
    userId: string,
    patch: { readonly displayName?: string; readonly avatarUrl?: string | null },
  ): Promise<void> {
    for (const client of this.clients) {
      if (client.foreignScope) continue;
      if (client.userId !== userId) continue;
      if (patch.displayName !== undefined && patch.displayName.trim()) {
        client.displayName = patch.displayName.trim().slice(0, 128);
      }
      if (patch.avatarUrl !== undefined) {
        client.avatarUrl = patch.avatarUrl;
      }
    }
  }

  async ownsThread(threadId: string): Promise<boolean> {
    const row = this.getThreadRow(threadId);
    return Boolean(row && row.deleted_at === null);
  }

  async isThreadInCallerSandbox(
    callerThreadId: string | null,
    targetThreadId: string,
  ): Promise<boolean> {
    if (!callerThreadId) return false;
    if (callerThreadId === targetThreadId) return true;
    const callerRow = this.getThreadRow(callerThreadId);
    const targetRow = this.getThreadRow(targetThreadId);
    if (!callerRow || !targetRow) return false;
    return callerRow.sandbox_id === targetRow.sandbox_id;
  }

  async closeClientSessions(sessionId?: string): Promise<number> {
    let closed = 0;
    for (const c of Array.from(this.clients)) {
      if (c.foreignScope) continue;
      if (sessionId && c.sessionId !== sessionId) continue;
      try {
        c.ws.close(4001, "Session revoked");
      } catch {
        // ignore
      }
      closed++;
    }
    return closed;
  }

  async hasThreadsForProject(projectId: string): Promise<boolean> {
    const row = this.ctx.storage.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM thread_registry WHERE project_id = ? AND deleted_at IS NULL AND prewarmed_only = 0`,
        projectId,
      )
      .toArray()[0];
    return (row?.cnt ?? 0) > 0;
  }

  async notifyProjectRemoved(projectId: string): Promise<void> {
    const sequence = this.bumpShellSeq();
    this.broadcastShellItem({
      kind: "project.removed",
      sequence,
      projectId,
    });
  }

  async exportSharedThreadSummaryForFork(sourceThreadId: string): Promise<{
    readonly projectId: string;
    readonly title: string;
    readonly branch: string | null;
    readonly modelSelectionJson: string | null;
    readonly searchText: string | null;
    readonly transcriptSummary: string | null;
  } | null> {
    const row = this.getThreadRow(sourceThreadId);
    if (!row || row.deleted_at !== null) return null;
    let shell: Record<string, unknown> | null = null;
    if (row.shell_json) {
      try {
        shell = JSON.parse(row.shell_json) as Record<string, unknown>;
      } catch {
        shell = null;
      }
    }
    const title = extractStringField(shell, "title") ?? "Shared thread";
    let projectionMessages: ReadonlyArray<unknown> | null = null;
    try {
      let conn = this.getOpenUpstream(row.sandbox_id);
      if (!conn) {
        const meta = this.readMeta();
        if (meta.owner_org_id && meta.owner_user_id && meta.broker_origin) {
          conn = await this.getOrOpenUpstream(row.sandbox_id, {
            orgId: meta.owner_org_id,
            userId: meta.owner_user_id,
            brokerOrigin: meta.broker_origin,
            threadId: sourceThreadId,
          });
          await conn.ready;
        }
      }
      if (conn && !conn.closed && conn.ws.readyState === 1) {
        const projection = (await this.callUpstreamRpcOnce(
          conn,
          ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
          { threadId: sourceThreadId },
        )) as { messages?: ReadonlyArray<unknown> } | null;
        if (projection && Array.isArray(projection.messages)) {
          projectionMessages = projection.messages;
        }
      }
    } catch {
      projectionMessages = null;
    } finally {
      this.pruneUnusedUpstreams();
    }
    const transcriptSummary = buildSanitizedForkTranscript({
      title,
      messages: projectionMessages,
      fallbackSearchText: row.search_text,
    });
    return {
      projectId: row.project_id,
      title,
      branch: extractStringField(shell, "branch"),
      modelSelectionJson: shell?.modelSelection ? JSON.stringify(shell.modelSelection) : null,
      searchText: row.search_text,
      transcriptSummary,
    };
  }

  async resolveHttpSandboxTarget(input: {
    readonly orgId: string;
    readonly threadId: string | null;
    readonly assetTokenPrefix: string | null;
    readonly attachmentId: string | null;
    readonly workspaceRoot: string | null;
  }): Promise<{ readonly threadId: string; readonly sandboxId: string } | null> {
    if (input.assetTokenPrefix) {
      const hit = this.assetRouteByKey.get(`tok:${input.assetTokenPrefix}`);
      if (hit) return hit;
    }
    if (input.attachmentId) {
      const hit = this.assetRouteByKey.get(`att:${input.attachmentId}`);
      if (hit) return hit;
    }
    if (input.threadId) {
      const row = this.getThreadRow(input.threadId);
      // Never route to an unowned or unregistered thread VM.
      if (!row || row.deleted_at !== null) return null;
      return {
        threadId: input.threadId,
        sandboxId: row.sandbox_id,
      };
    }
    if (input.workspaceRoot) {
      const project = await orgStub(this.env, input.orgId).getProjectByWorkspaceRoot(
        input.workspaceRoot,
      );
      if (project) {
        const recentForProject = this.ctx.storage.sql
          .exec<ThreadRegistryRow>(
            `SELECT * FROM thread_registry
             WHERE project_id = ? AND deleted_at IS NULL AND thread_id != ?
             ORDER BY prewarmed_only ASC, updated_at DESC LIMIT 1`,
            project.id,
            MINI_ORB_THREAD_ID,
          )
          .toArray()[0];
        if (recentForProject) {
          return {
            threadId: recentForProject.thread_id,
            sandboxId: recentForProject.sandbox_id,
          };
        }
      }
    }
    for (const c of this.clients) {
      if (c.activeThreadId) {
        const row = this.getThreadRow(c.activeThreadId);
        if (row && row.deleted_at === null) {
          return {
            threadId: c.activeThreadId,
            sandboxId: row.sandbox_id,
          };
        }
      }
    }
    const latest = this.ctx.storage.sql
      .exec<ThreadRegistryRow>(
        `SELECT * FROM thread_registry
         WHERE deleted_at IS NULL AND thread_id != ?
         ORDER BY prewarmed_only ASC, updated_at DESC LIMIT 1`,
        MINI_ORB_THREAD_ID,
      )
      .toArray()[0];
    if (latest) {
      return { threadId: latest.thread_id, sandboxId: latest.sandbox_id };
    }
    return null;
  }

  async getActiveMiniOrbSandbox(): Promise<{
    readonly threadId: string;
    readonly sandboxId: string;
  } | null> {
    const row = this.getThreadRow(MINI_ORB_THREAD_ID);
    if (!row || row.deleted_at !== null) return null;
    const upstream = this.upstreams.get(row.sandbox_id);
    if (!upstream || upstream.closed || upstream.ws.readyState !== 1) return null;
    return { threadId: row.thread_id, sandboxId: row.sandbox_id };
  }

  private broadcastShellItem(item: Record<string, unknown>): void {
    const itemThreadId =
      typeof item.threadId === "string"
        ? item.threadId
        : item.thread && typeof item.thread === "object"
          ? extractStringField(item.thread as Record<string, unknown>, "id")
          : null;
    if (isMiniOrbThreadId(itemThreadId)) {
      return;
    }
    for (const client of this.clients) {
      if (client.foreignScope) continue;
      for (const reqId of client.shellSubReqIds) {
        sendRpcChunk(client, reqId, [item]);
      }
    }
  }

  private broadcastConfigSnapshot(config: Record<string, unknown>): void {
    for (const client of this.clients) {
      if (client.foreignScope || client.configSubReqIds.size === 0) continue;
      const event = {
        version: 1,
        type: "snapshot",
        config: this.customizeServerConfigForClient(config, client),
      };
      for (const reqId of client.configSubReqIds) {
        sendRpcChunk(client, reqId, [event]);
      }
    }
  }

  private rememberHubOwner(orgId: string, userId: string, brokerOrigin: string): void {
    if (!orgId || !userId) return;
    const meta = this.readMeta();
    if (
      meta.owner_org_id === orgId &&
      meta.owner_user_id === userId &&
      meta.broker_origin === brokerOrigin
    ) {
      return;
    }
    this.ctx.storage.sql.exec(
      `UPDATE hub_meta SET owner_org_id = ?, owner_user_id = ?, broker_origin = ?, updated_at = ? WHERE id = 'primary'`,
      orgId,
      userId,
      brokerOrigin,
      Date.now(),
    );
  }

  // ── Control-Plane R2 Attachments ──────────────────────────────────────────

  async markHubAttachmentUploaded(input: {
    readonly attachmentId: string;
    readonly r2Key: string;
    readonly sizeBytes: number;
  }): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE hub_attachments SET r2_key = ?, size_bytes = ?, uploaded_at = ? WHERE attachment_id = ?`,
      input.r2Key,
      input.sizeBytes,
      Date.now(),
      input.attachmentId,
    );
  }

  async lookupHubAttachment(attachmentId: string): Promise<{
    readonly attachmentId: string;
    readonly threadId: string | null;
    readonly r2Key: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly ext: string;
    readonly kind: string;
  } | null> {
    const trimmed = attachmentId.trim();
    if (!trimmed) return null;
    const uuid = parseAttachmentUuidFromId(trimmed);
    const row = uuid
      ? this.ctx.storage.sql
          .exec<HubAttachmentRow>(
            `SELECT * FROM hub_attachments
             WHERE deleted_at IS NULL AND (attachment_id = ? OR uuid = ?)
             ORDER BY uploaded_at DESC NULLS LAST LIMIT 1`,
            trimmed,
            uuid,
          )
          .toArray()[0]
      : this.ctx.storage.sql
          .exec<HubAttachmentRow>(
            `SELECT * FROM hub_attachments WHERE deleted_at IS NULL AND attachment_id = ? LIMIT 1`,
            trimmed,
          )
          .toArray()[0];
    if (!row || row.uploaded_at === null) return null;
    return {
      attachmentId: row.attachment_id,
      threadId: row.thread_id,
      r2Key: row.r2_key,
      fileName: row.file_name,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      ext: row.ext,
      kind: row.kind,
    };
  }

  private async materializePayloadAttachments(
    sandboxId: string,
    threadId: string,
    payload: unknown,
  ): Promise<void> {
    const ids = extractAttachmentIdsFromRpcPayload(payload);
    if (ids.length === 0) return;
    const items: Array<{
      readonly r2Key: string;
      readonly attachmentId: string;
      readonly ext: string;
    }> = [];
    for (const id of ids) {
      const record = await this.lookupHubAttachment(id);
      if (!record) continue;
      items.push({
        r2Key: record.r2Key,
        attachmentId: id,
        ext: record.ext,
      });
      this.ctx.storage.sql.exec(
        `UPDATE hub_attachments SET thread_id = COALESCE(thread_id, ?) WHERE attachment_id = ?`,
        threadId,
        record.attachmentId,
      );
    }
    if (items.length === 0) return;
    const res = await threadComputeStub(this.env, sandboxId).materializeR2Attachments(items);
    if (res.materialized < items.length) {
      throw new Error(
        `Failed to materialize ${items.length - res.materialized} of ${items.length} attachments into sandbox ${sandboxId}.`,
      );
    }
  }

  // ── Control-Plane Scheduled Tasks + Cloudflare Durable Object Alarm ───────

  private listStoredScheduledTasks(): Array<StoredScheduledTask> {
    const rows = this.ctx.storage.sql
      .exec<ScheduledTaskRow>(`SELECT * FROM scheduled_tasks ORDER BY updated_at DESC`)
      .toArray();
    const tasks: Array<StoredScheduledTask> = [];
    for (const row of rows) {
      try {
        tasks.push(JSON.parse(row.task_json) as StoredScheduledTask);
      } catch {
        // skip malformed row
      }
    }
    return tasks;
  }

  private getStoredScheduledTask(taskId: string): StoredScheduledTask | null {
    const row = this.ctx.storage.sql
      .exec<ScheduledTaskRow>(`SELECT * FROM scheduled_tasks WHERE id = ?`, taskId)
      .toArray()[0];
    if (!row) return null;
    try {
      return JSON.parse(row.task_json) as StoredScheduledTask;
    } catch {
      return null;
    }
  }

  private saveStoredScheduledTask(task: StoredScheduledTask): void {
    const nextRunMs = task.enabled && task.nextRunAt ? Date.parse(task.nextRunAt) : null;
    this.ctx.storage.sql.exec(
      `INSERT INTO scheduled_tasks (id, task_json, enabled, next_run_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         task_json = excluded.task_json,
         enabled = excluded.enabled,
         next_run_at = excluded.next_run_at,
         updated_at = excluded.updated_at`,
      task.id,
      JSON.stringify(task),
      task.enabled ? 1 : 0,
      Number.isFinite(nextRunMs ?? NaN) ? nextRunMs : null,
      Date.now(),
    );
  }

  private broadcastScheduledTasks(): void {
    const payload = { tasks: this.listStoredScheduledTasks(), timeZone: "UTC" };
    for (const client of this.clients) {
      for (const reqId of client.scheduledTaskSubReqIds) {
        sendRpcChunk(client, reqId, [payload]);
      }
    }
  }

  private async recomputeScheduledTaskAlarm(): Promise<void> {
    const row = this.ctx.storage.sql
      .exec<{ next_run_at: number | null }>(
        `SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL`,
      )
      .toArray()[0];
    const nextMs = row?.next_run_at ?? null;
    if (nextMs !== null && Number.isFinite(nextMs)) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1_000, nextMs));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  private async runScheduledTaskInSandbox(
    task: StoredScheduledTask,
    ctx: { readonly orgId: string; readonly userId: string; readonly brokerOrigin: string },
  ): Promise<StoredScheduledTask> {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const runningTask: StoredScheduledTask = {
      ...task,
      lastRunAt: startedIso,
      lastRunStatus: "running",
      lastRunError: null,
      updatedAt: startedIso,
    };
    this.saveStoredScheduledTask(runningTask);
    this.broadcastScheduledTasks();

    try {
      const targetThreadId =
        task.threadMode !== "new_thread" && task.threadId ? task.threadId : crypto.randomUUID();
      const existingRow = this.getThreadRow(targetThreadId);
      const sandboxId =
        existingRow?.sandbox_id ??
        (await this.resolveSandboxIdForNewThread(ctx.orgId, ctx.userId, targetThreadId));

      if (!existingRow) {
        this.ctx.storage.sql.exec(
          `INSERT INTO thread_registry (thread_id, project_id, sandbox_id, prewarmed_only, created_at, updated_at)
           VALUES (?, ?, ?, 0, ?, ?)`,
          targetThreadId,
          task.projectId || "unknown",
          sandboxId,
          startedMs,
          startedMs,
        );
      }

      await this.ensureThreadSandboxReady({
        orgId: ctx.orgId,
        userId: ctx.userId,
        threadId: targetThreadId,
        projectId: task.projectId || null,
        sandboxId,
        brokerOrigin: ctx.brokerOrigin,
        prewarmedOnly: false,
      });

      const brokerToken = await mintSandboxBrokerToken(this.env, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        threadId: targetThreadId,
        repoFullName: null,
      });
      const upstream = await this.getOrOpenUpstream(sandboxId, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        brokerOrigin: ctx.brokerOrigin,
        brokerToken,
        threadId: targetThreadId,
      });
      await upstream.ready;

      let boundThreadId = targetThreadId;
      if (!existingRow || task.threadMode === "new_thread") {
        const launched = (await this.callUpstreamRpcOnce(
          upstream,
          ORCHESTRATION_V2_WS_METHODS.launchThread,
          {
            commandId: `cmd:sched:${task.id}:${startedMs}`,
            threadId: targetThreadId,
            projectId: task.projectId,
            title: task.title,
            modelSelection: task.modelSelection,
            runtimeMode: task.runtimeMode,
            interactionMode: task.interactionMode,
            workspaceStrategy: task.workspaceStrategy,
            initialMessage: {
              messageId: crypto.randomUUID(),
              text: task.prompt,
              attachments: [],
            },
            createdBy: "automation",
            creationSource: "scheduled_task",
          },
        )) as { threadId?: string; thread?: { id?: string } } | null;
        if (launched?.threadId) {
          boundThreadId = launched.threadId;
        } else if (launched?.thread?.id) {
          boundThreadId = launched.thread.id;
        }
      } else {
        await this.callUpstreamRpcOnce(upstream, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "message.dispatch",
          commandId: `cmd:sched:${task.id}:${startedMs}`,
          threadId: targetThreadId,
          messageId: crypto.randomUUID(),
          text: task.prompt,
          attachments: [],
          modelSelection: task.modelSelection,
          runtimeMode: task.runtimeMode,
          interactionMode: task.interactionMode,
          ...(task.threadMode === "fresh_session" ? { freshContext: true } : {}),
        });
      }

      const finishedMs = Date.now();
      const finishedIso = new Date(finishedMs).toISOString();
      const disableAfterOnce = task.schedule.type === "once";
      const nextEnabled = disableAfterOnce ? false : task.enabled;
      const nextRunMs = nextEnabled ? computeNextRunAtMs(task.schedule, finishedMs) : null;
      const succeededTask: StoredScheduledTask = {
        ...runningTask,
        enabled: nextEnabled,
        threadId: task.threadMode === "new_thread" ? null : boundThreadId,
        lastRunStatus: "succeeded",
        lastRunError: null,
        runCount: task.runCount + 1,
        nextRunAt: nextRunMs ? new Date(nextRunMs).toISOString() : null,
        updatedAt: finishedIso,
      };
      this.saveStoredScheduledTask(succeededTask);
      this.broadcastScheduledTasks();
      await this.recomputeScheduledTaskAlarm();
      return succeededTask;
    } catch (err) {
      const finishedMs = Date.now();
      const finishedIso = new Date(finishedMs).toISOString();
      const nextRunMs = task.enabled ? computeNextRunAtMs(task.schedule, finishedMs) : null;
      const failedTask: StoredScheduledTask = {
        ...runningTask,
        lastRunStatus: "failed",
        lastRunError: err instanceof Error ? err.message : String(err),
        runCount: task.runCount + 1,
        nextRunAt: nextRunMs ? new Date(nextRunMs).toISOString() : null,
        updatedAt: finishedIso,
      };
      this.saveStoredScheduledTask(failedTask);
      this.broadcastScheduledTasks();
      await this.recomputeScheduledTaskAlarm();
      return failedTask;
    }
  }

  override async alarm(): Promise<void> {
    const meta = this.readMeta();
    if (!meta.owner_org_id || !meta.owner_user_id || !meta.broker_origin) {
      return;
    }
    const nowMs = Date.now();
    const dueRows = this.ctx.storage.sql
      .exec<ScheduledTaskRow>(
        `SELECT * FROM scheduled_tasks
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?`,
        nowMs + 2_000,
      )
      .toArray();
    for (const row of dueRows) {
      let task: StoredScheduledTask;
      try {
        task = JSON.parse(row.task_json) as StoredScheduledTask;
      } catch {
        continue;
      }
      await this.runScheduledTaskInSandbox(task, {
        orgId: meta.owner_org_id,
        userId: meta.owner_user_id,
        brokerOrigin: meta.broker_origin,
      });
    }
    await this.recomputeScheduledTaskAlarm();
  }

  // ── Direct GitHub Token Resolution (0 containers woken) ───────────────────

  private async resolveGitHubAuth(
    orgId: string,
    userId: string,
    repoFullName?: string | null,
  ): Promise<{ readonly token: string | null; readonly login: string | null }> {
    const userToken = await orgMemberStub(this.env, orgId, userId)
      .getFreshGitHubToken(userId)
      .catch(() => null);
    const login = userToken?.githubLogin ?? null;
    if (repoFullName) {
      const leased = await orgStub(this.env, orgId)
        .mintGitToken({ repoFullName, fallbackUserId: userId })
        .catch(() => null);
      if (leased?.token) return { token: leased.token, login };
    }
    return { token: userToken?.token ?? null, login };
  }

  // ── Authoritative Control-Plane Thread Organization (0 containers woken) ─

  private applyHubThreadOrganization(
    threadId: string,
    cmdType: string,
    payload: Record<string, unknown>,
  ): boolean {
    const row = this.getThreadRow(threadId);
    if (!row || !row.shell_json) return false;
    if (
      isMiniOrbThreadId(threadId) &&
      (cmdType === "thread.delete" || cmdType === "thread.archive")
    ) {
      return true;
    }
    let shell: Record<string, unknown>;
    try {
      shell = JSON.parse(row.shell_json) as Record<string, unknown>;
    } catch {
      return false;
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const wasArchived = row.archived_at !== null;
    let nextArchivedAt = row.archived_at;
    let deletedAt = row.deleted_at;

    switch (cmdType) {
      case "thread.meta.update":
      case "thread.metadata.update": {
        syncHubShellRename(shell, payload.title);
        break;
      }
      case "thread.archive": {
        nextArchivedAt = nowMs;
        shell.archivedAt = nowIso;
        break;
      }
      case "thread.unarchive": {
        nextArchivedAt = null;
        shell.archivedAt = null;
        break;
      }
      case "thread.settle": {
        shell.settledAt = nowIso;
        shell.settledOverride = "settled";
        break;
      }
      case "thread.unsettle": {
        shell.settledAt = null;
        shell.settledOverride = "active";
        break;
      }
      case "thread.pin": {
        shell.pinnedAt = nowIso;
        break;
      }
      case "thread.unpin": {
        shell.pinnedAt = null;
        break;
      }
      case "thread.persistent-identity.set": {
        const resolved = resolveHubPersistentIdentity(shell.persistentIdentity, payload);
        if (!resolved.ok) return false;
        shell.persistentIdentity = resolved.identity;
        if (resolved.identity !== null) {
          shell.title = resolved.identity.name;
        }
        break;
      }
      case "thread.snooze": {
        shell.snoozedUntil =
          typeof payload.snoozedUntil === "string"
            ? payload.snoozedUntil
            : typeof payload.until === "string"
              ? payload.until
              : new Date(nowMs + 3_600_000).toISOString();
        break;
      }
      case "thread.unsnooze": {
        shell.snoozedUntil = null;
        break;
      }
      case "thread.markRead":
      case "thread.mark-read": {
        shell.unread = false;
        shell.markedUnreadAt = null;
        break;
      }
      case "thread.markUnread":
      case "thread.mark-unread": {
        shell.unread = true;
        shell.markedUnreadAt = nowIso;
        break;
      }
      case "thread.delete": {
        if (payload.onlyIfUnused === true) {
          return false;
        }
        deletedAt = nowMs;
        shell.deletedAt = nowIso;
        break;
      }
      default:
        return false;
    }

    shell.updatedAt = nowIso;
    this.ctx.storage.sql.exec(
      `UPDATE thread_registry SET shell_json = ?, archived_at = ?, deleted_at = ?, updated_at = ? WHERE thread_id = ?`,
      JSON.stringify(shell),
      nextArchivedAt,
      deletedAt,
      nowMs,
      threadId,
    );

    if (cmdType === "thread.settle" || cmdType === "thread.archive") {
      this.requestHotbedSleep(row.sandbox_id);
    }
    if (deletedAt !== null) {
      const seq = this.bumpShellSeq();
      this.broadcastShellItem({
        kind: "thread.removed",
        sequence: seq,
        location: wasArchived ? "archived" : "active",
        threadId,
      });
      const meta = this.readMeta();
      if (meta.owner_org_id && meta.owner_user_id) {
        this.ctx.waitUntil(
          this.handleSharedThreadDeleted(meta.owner_org_id, meta.owner_user_id, threadId).catch(
            () => {},
          ),
        );
      }
    } else if (nextArchivedAt !== null && !wasArchived) {
      this.broadcastShellItem({
        kind: "thread.removed",
        sequence: this.bumpShellSeq(),
        location: "active",
        threadId,
      });
      this.broadcastShellItem({
        kind: "thread.updated",
        sequence: this.bumpShellSeq(),
        location: "archived",
        thread: shell,
      });
    } else if (nextArchivedAt === null && wasArchived) {
      this.broadcastShellItem({
        kind: "thread.removed",
        sequence: this.bumpShellSeq(),
        location: "archived",
        threadId,
      });
      this.broadcastShellItem({
        kind: "thread.updated",
        sequence: this.bumpShellSeq(),
        location: "active",
        thread: shell,
      });
    } else {
      this.broadcastShellItem({
        kind: "thread.updated",
        sequence: this.bumpShellSeq(),
        location: nextArchivedAt !== null ? "archived" : "active",
        thread: shell,
      });
    }
    if (deletedAt === null) {
      const meta = this.readMeta();
      if (meta.owner_org_id && meta.owner_user_id) {
        const ownerOrgId = meta.owner_org_id;
        const ownerUserId = meta.owner_user_id;
        this.ctx.waitUntil(
          this.isThreadSharedByOwner(ownerOrgId, ownerUserId, threadId)
            .then((shared) => {
              if (!shared) return;
              return this.syncSharedThreadShellAndFanOut({
                orgId: ownerOrgId,
                ownerUserId,
                threadId,
                shell,
                sandboxId: row.sandbox_id,
                projectId: row.project_id,
              });
            })
            .catch(() => {}),
        );
      }
    }
    return true;
  }

  private enqueuePendingOrgOp(
    threadId: string,
    commandType: string,
    payload: Record<string, unknown>,
  ): void {
    const row = this.getThreadRow(threadId);
    if (!row) return;
    let ops: Array<PendingOrgOp> = [];
    if (row.pending_org_ops_json) {
      try {
        const parsed = JSON.parse(row.pending_org_ops_json);
        if (Array.isArray(parsed)) ops = parsed as Array<PendingOrgOp>;
      } catch {
        ops = [];
      }
    }
    const sanitizedPayload: Record<string, unknown> = { ...payload };
    delete sanitizedPayload.type;
    delete sanitizedPayload.commandId;
    delete sanitizedPayload.threadId;
    ops.push({ commandType, payload: sanitizedPayload });
    this.ctx.storage.sql.exec(
      `UPDATE thread_registry SET pending_org_ops_json = ?, updated_at = ? WHERE thread_id = ?`,
      JSON.stringify(ops.slice(-32)),
      Date.now(),
      threadId,
    );
  }

  private applyPendingOrgOpsToShell(
    shell: Record<string, unknown>,
    pendingOpsJson: string | null,
    nowIso: string,
  ): Record<string, unknown> {
    if (!pendingOpsJson) return shell;
    let ops: Array<PendingOrgOp> = [];
    try {
      const parsed = JSON.parse(pendingOpsJson);
      if (Array.isArray(parsed)) ops = parsed as Array<PendingOrgOp>;
    } catch {
      return shell;
    }
    if (ops.length === 0) return shell;
    const next = { ...shell };
    for (const op of ops) {
      switch (op.commandType) {
        case "thread.meta.update":
        case "thread.metadata.update":
          syncHubShellRename(next, op.payload.title);
          break;
        case "thread.archive":
          next.archivedAt = next.archivedAt ?? nowIso;
          break;
        case "thread.unarchive":
          next.archivedAt = null;
          break;
        case "thread.settle":
          next.settledAt = next.settledAt ?? nowIso;
          next.settledOverride = "settled";
          break;
        case "thread.unsettle":
          next.settledAt = null;
          next.settledOverride = "active";
          break;
        case "thread.pin":
          next.pinnedAt = next.pinnedAt ?? nowIso;
          break;
        case "thread.unpin":
          next.pinnedAt = null;
          break;
        case "thread.persistent-identity.set": {
          const resolved = resolveHubPersistentIdentity(next.persistentIdentity, op.payload);
          if (resolved.ok) {
            next.persistentIdentity = resolved.identity;
            if (resolved.identity !== null) {
              next.title = resolved.identity.name;
            }
          }
          break;
        }
        case "thread.snooze":
          next.snoozedUntil =
            typeof op.payload.snoozedUntil === "string"
              ? op.payload.snoozedUntil
              : typeof op.payload.until === "string"
                ? op.payload.until
                : next.snoozedUntil;
          break;
        case "thread.unsnooze":
          next.snoozedUntil = null;
          break;
        case "thread.markRead":
        case "thread.mark-read":
          next.unread = false;
          next.markedUnreadAt = null;
          break;
        case "thread.markUnread":
        case "thread.mark-unread":
          next.unread = true;
          next.markedUnreadAt = next.markedUnreadAt ?? nowIso;
          break;
        case "thread.delete":
          next.deletedAt = next.deletedAt ?? nowIso;
          break;
      }
    }
    return next;
  }

  private async replayPendingOrgOpsForSandbox(
    sandboxId: string,
    conn: UpstreamConnection,
  ): Promise<void> {
    if (conn.closed || conn.ws.readyState !== 1) return;
    const rows = this.ctx.storage.sql
      .exec<ThreadRegistryRow>(
        `SELECT * FROM thread_registry WHERE sandbox_id = ? AND pending_org_ops_json IS NOT NULL`,
        sandboxId,
      )
      .toArray();
    for (const row of rows) {
      let ops: Array<PendingOrgOp> = [];
      try {
        const parsed = JSON.parse(row.pending_org_ops_json ?? "[]");
        if (Array.isArray(parsed)) ops = parsed as Array<PendingOrgOp>;
      } catch {
        ops = [];
      }
      if (ops.length === 0) {
        this.ctx.storage.sql.exec(
          `UPDATE thread_registry SET pending_org_ops_json = NULL WHERE thread_id = ?`,
          row.thread_id,
        );
        continue;
      }
      let allDelivered = true;
      for (const op of ops) {
        try {
          await this.callUpstreamRpcOnce(conn, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
            type: op.commandType,
            commandId: `cmd:hub-reconcile:${crypto.randomUUID()}`,
            threadId: row.thread_id,
            ...op.payload,
          });
        } catch {
          allDelivered = false;
          break;
        }
      }
      if (allDelivered) {
        this.ctx.storage.sql.exec(
          `UPDATE thread_registry SET pending_org_ops_json = NULL WHERE thread_id = ?`,
          row.thread_id,
        );
      }
    }
  }

  private touchSandboxHeartbeat(sandboxId: string): void {
    const now = Date.now();
    const last = this.lastHeartbeatBySandbox.get(sandboxId) ?? 0;
    if (now - last < 60_000) return;
    this.lastHeartbeatBySandbox.set(sandboxId, now);
    this.ctx.waitUntil(
      threadComputeStub(this.env, sandboxId)
        .heartbeatActivity()
        .catch(() => {}),
    );
  }

  private async resolveSandboxIdForNewThread(
    orgId: string,
    userId: string,
    threadId: string,
    modelSelection?: unknown,
  ): Promise<string> {
    const selObj =
      modelSelection && typeof modelSelection === "object"
        ? (modelSelection as Record<string, unknown>)
        : null;
    const selProvider =
      extractStringField(selObj, "instanceId") ??
      extractStringField(selObj, "provider") ??
      extractStringField(selObj, "providerInstanceId");
    if (selProvider === "pi" && this.env.DURABLE_PI_THREAD_DO) {
      return vmIdForDurablePiThread(orgId, userId, threadId);
    }
    const resolved = await resolveOrgSandboxBackend(this.env, orgId).catch(() => null);
    const effectiveBackend = resolved?.backend ?? resolveDefaultNewOrgBackendKind(this.env);
    if (effectiveBackend === "durable-pi" && this.env.DURABLE_PI_THREAD_DO) {
      return vmIdForDurablePiThread(orgId, userId, threadId);
    }
    return vmIdForThread(orgId, userId, threadId);
  }

  async getEnvironmentId(): Promise<string> {
    return this.readMeta().environment_id;
  }

  async getThreadSandboxId(_orgId: string, threadId: string): Promise<string | null> {
    const row = this.getThreadRow(threadId);
    if (!row || row.deleted_at !== null) return null;
    return row.sandbox_id;
  }

  async listRegisteredThreads(): Promise<
    ReadonlyArray<{
      readonly threadId: string;
      readonly projectId: string;
      readonly sandboxId: string;
      readonly prewarmedOnly: boolean;
      readonly parentThreadId: string | null;
      readonly updatedAt: number;
    }>
  > {
    return this.ctx.storage.sql
      .exec<ThreadRegistryRow>(
        "SELECT * FROM thread_registry WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 100",
      )
      .toArray()
      .map((r) => ({
        threadId: r.thread_id,
        projectId: r.project_id,
        sandboxId: r.sandbox_id,
        prewarmedOnly: r.prewarmed_only === 1,
        parentThreadId: r.parent_thread_id,
        updatedAt: r.updated_at,
      }));
  }

  /** Returns sandbox IDs that belong exclusively to deleted threads (for sweeping leaked VMs). */
  async listDeletedOnlySandboxIds(): Promise<ReadonlyArray<string>> {
    return this.ctx.storage.sql
      .exec<{ sandbox_id: string }>(
        `SELECT DISTINCT sandbox_id FROM thread_registry
         WHERE deleted_at IS NOT NULL
           AND sandbox_id NOT IN (
             SELECT sandbox_id FROM thread_registry WHERE deleted_at IS NULL
           )
         ORDER BY deleted_at DESC LIMIT 100`,
      )
      .toArray()
      .map((r) => r.sandbox_id);
  }

  async notifyProjectAdded(project: StoredOrgProject): Promise<void> {
    const sequence = this.bumpShellSeq();
    this.broadcastShellItem({
      kind: "project.updated",
      sequence,
      project: projectToShell(project),
    });
  }

  async invalidateConfigCache(): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE hub_meta SET cached_server_config_json = NULL, cached_server_config_version = NULL, updated_at = ? WHERE id = 'primary'`,
      Date.now(),
    );
  }

  async broadcastCredentialsChanged(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
  }): Promise<void> {
    await this.invalidateConfigCache();
    const envId = this.readMeta().environment_id;
    // Sync credentials into all currently open per-thread sandboxes (skip foreign hub relays).
    const activeSandboxIds = new Set<string>(
      [...this.upstreams.entries()].filter(([, c]) => !c.isForeign).map(([sid]) => sid),
    );
    const recent = this.ctx.storage.sql
      .exec<ThreadRegistryRow>(
        "SELECT * FROM thread_registry WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 8",
      )
      .toArray();
    for (const r of recent) {
      activeSandboxIds.add(r.sandbox_id);
    }
    const brokerToken = await mintSandboxBrokerToken(this.env, {
      orgId: input.orgId,
      userId: input.userId,
      threadId: "cred-sync",
      repoFullName: null,
    });
    await Promise.all(
      [...activeSandboxIds].map((sandboxId) =>
        threadComputeStub(this.env, sandboxId)
          .syncCredentialsAndRestart({
            orgId: input.orgId,
            userId: input.userId,
            environmentId: envId,
            brokerOrigin: input.brokerOrigin,
            brokerToken,
          })
          .catch(() => {}),
      ),
    );
    // Re-probe fresh ServerConfig (e.g. updated Antigravity / Claude / Codex provider statuses) and push to browsers.
    const refreshed = await this.fetchAndCacheServerConfig(input, true).catch(() => null);
    if (refreshed) {
      this.broadcastConfigSnapshot(refreshed);
    }
  }

  /**
   * Eagerly forks a dedicated per-thread container while the user is typing in the new message box.
   */
  async prewarmDraftThread(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly threadId: string;
    readonly projectId: string;
    readonly brokerOrigin: string;
  }): Promise<{ readonly sandboxId: string; readonly alreadyRegistered: boolean }> {
    const existing = this.getThreadRow(input.threadId);
    const sandboxId =
      existing?.sandbox_id ??
      (await this.resolveSandboxIdForNewThread(input.orgId, input.userId, input.threadId));
    const now = Date.now();
    if (!existing) {
      this.ctx.storage.sql.exec(
        `INSERT INTO thread_registry (thread_id, project_id, sandbox_id, prewarmed_only, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
        input.threadId,
        input.projectId,
        sandboxId,
        now,
        now,
      );
    } else if (
      existing.prewarmed_only === 1 &&
      existing.deleted_at === null &&
      existing.project_id !== input.projectId
    ) {
      this.ctx.storage.sql.exec(
        `UPDATE thread_registry SET project_id = ?, updated_at = ? WHERE thread_id = ?`,
        input.projectId,
        now,
        input.threadId,
      );
    }

    this.ctx.waitUntil(
      this.ensureThreadSandboxReady({
        orgId: input.orgId,
        userId: input.userId,
        threadId: input.threadId,
        projectId: input.projectId,
        sandboxId,
        brokerOrigin: input.brokerOrigin,
        prewarmedOnly: existing ? existing.prewarmed_only === 1 : true,
      }).catch((err) => {
        console.warn(
          `[WorkspaceHubDO] prewarmDraftThread(${input.threadId}) failed:`,
          err instanceof Error ? err.message : String(err),
        );
      }),
    );

    return { sandboxId, alreadyRegistered: existing !== null };
  }

  private async ensureThreadSandboxReady(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly threadId: string;
    readonly projectId: string | null;
    readonly sandboxId: string;
    readonly brokerOrigin: string;
    readonly prewarmedOnly: boolean;
    readonly forkSnapshot?: {
      readonly snapshotId: string;
      readonly snapshotImage: string;
      readonly daemonToken?: string | null;
    } | null;
  }): Promise<void> {
    const existing = this.readyPromises.get(input.sandboxId);
    if (existing) {
      await existing;
      if (!input.prewarmedOnly) {
        await threadComputeStub(this.env, input.sandboxId)
          .claimForThread()
          .catch(() => {});
      }
      return;
    }
    const work = this.ensureThreadSandboxReadyInner(input).finally(() => {
      if (this.readyPromises.get(input.sandboxId) === work) {
        this.readyPromises.delete(input.sandboxId);
      }
    });
    this.readyPromises.set(input.sandboxId, work);
    await work;
  }

  private async ensureThreadSandboxReadyInner(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly threadId: string;
    readonly projectId: string | null;
    readonly sandboxId: string;
    readonly brokerOrigin: string;
    readonly prewarmedOnly: boolean;
    readonly forkSnapshot?: {
      readonly snapshotId: string;
      readonly snapshotImage: string;
      readonly daemonToken?: string | null;
    } | null;
  }): Promise<void> {
    const envId = this.readMeta().environment_id;
    const project = input.projectId
      ? await orgStub(this.env, input.orgId).getProject(input.projectId)
      : null;

    const isDurablePi = isDurablePiSandboxId(input.sandboxId);
    const orgBackend = isDurablePi
      ? null
      : await resolveOrgSandboxBackend(this.env, input.orgId).catch(() => null);
    const backendKind = orgBackend?.backend ?? "cloudflare";
    const projectBaseMatchesBackend =
      !isDurablePi &&
      Boolean(
        project?.baseSnapshotId &&
        (backendKind === "hotbed"
          ? project.baseSnapshotImage?.startsWith("hotbed:") &&
            project.baseSnapshotImage.split(":").length >= 3
          : !project.baseSnapshotImage?.startsWith("hotbed:")),
      );
    const usableProjectBaseId = projectBaseMatchesBackend
      ? (project?.baseSnapshotId ?? null)
      : null;
    const usableProjectBaseImage = projectBaseMatchesBackend
      ? (project?.baseSnapshotImage ?? null)
      : null;

    const baseSnapshotId = isDurablePi
      ? null
      : (input.forkSnapshot?.snapshotId ?? usableProjectBaseId);
    const baseSnapshotImage = isDurablePi
      ? null
      : (input.forkSnapshot?.snapshotImage ?? usableProjectBaseImage);
    const baseDaemonToken = isDurablePi
      ? null
      : (input.forkSnapshot?.daemonToken ??
        (input.forkSnapshot || !projectBaseMatchesBackend
          ? null
          : (project?.baseSnapshotDaemonToken ?? null)));

    let githubToken: string | null = null;
    if (project?.repoFullName && (!baseSnapshotId || isDurablePi)) {
      try {
        const leased = await orgStub(this.env, input.orgId).mintGitToken({
          repoFullName: project.repoFullName,
          fallbackUserId: input.userId,
        });
        githubToken = leased.token;
      } catch {
        githubToken = null;
      }
    }

    const brokerToken = await mintSandboxBrokerToken(this.env, {
      orgId: input.orgId,
      userId: input.userId,
      threadId: input.threadId,
      repoFullName: project?.repoFullName ?? null,
    });

    const meta = this.readMeta();
    await threadComputeStub(this.env, input.sandboxId).prepareThreadSandbox({
      orgId: input.orgId,
      userId: input.userId,
      threadId: input.threadId,
      environmentId: envId,
      projectId: project?.id ?? input.projectId,
      projectTitle: project?.title ?? null,
      repoFullName: project?.repoFullName ?? null,
      defaultBranch: project?.defaultBranch ?? null,
      workspaceRoot: project?.workspaceRoot ?? null,
      githubToken,
      baseSnapshotId,
      baseSnapshotImage,
      baseDaemonToken,
      cachedSettingsJson: meta.cached_settings_json,
      cachedKeybindingsJson: meta.keybindings_json,
      skipProjectBootstrap: Boolean(input.forkSnapshot),
      prewarmedOnly: input.prewarmedOnly,
      brokerOrigin: input.brokerOrigin,
      brokerToken,
    });

    // If this project doesn't have a reusable repo base snapshot for the active VM backend yet,
    // build one asynchronously in the dedicated RepoBase builder sandbox.
    if (!isDurablePi && project?.repoFullName && !usableProjectBaseId && !input.forkSnapshot) {
      this.ctx.waitUntil(
        this.ensureRepoBaseSnapshot({
          orgId: input.orgId,
          userId: input.userId,
          project,
          brokerOrigin: input.brokerOrigin,
        }).catch(() => {}),
      );
    }
  }

  scheduleRepoBaseSnapshot(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly project: StoredOrgProject;
    readonly brokerOrigin: string;
  }): void {
    if (!input.project.repoFullName) return;
    this.ctx.waitUntil(
      this.ensureRepoBaseSnapshot(input).catch((err) => {
        console.warn(
          `[dockyard/projects] Base snapshot build warning for ${input.project.repoFullName}:`,
          err instanceof Error ? err.message : String(err),
        );
      }),
    );
  }

  async ensureRepoBaseSnapshot(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly project: StoredOrgProject;
    readonly brokerOrigin: string;
  }): Promise<{ readonly snapshotId: string; readonly snapshotImage: string } | null> {
    if (!input.project.repoFullName) return null;
    const orgBackend = await resolveOrgSandboxBackend(this.env, input.orgId).catch(() => null);
    if (orgBackend?.backend === "durable-pi") return null;
    const envId = this.readMeta().environment_id;
    let githubToken: string | null = null;
    try {
      const leased = await orgStub(this.env, input.orgId).mintGitToken({
        repoFullName: input.project.repoFullName,
        fallbackUserId: input.userId,
      });
      githubToken = leased.token;
    } catch {
      githubToken = null;
    }
    const brokerToken = await mintSandboxBrokerToken(this.env, {
      orgId: input.orgId,
      userId: input.userId,
      threadId: `base-${input.project.id}`,
      repoFullName: input.project.repoFullName,
    });
    const baseVmId = vmIdForRepoBase(input.orgId, input.project.id);
    const snap = await sandboxVmStub(this.env, baseVmId).buildRepoBaseSnapshot({
      orgId: input.orgId,
      userId: input.userId,
      environmentId: envId,
      projectId: input.project.id,
      repoFullName: input.project.repoFullName,
      title: input.project.title,
      defaultBranch: input.project.defaultBranch,
      workspaceRoot: input.project.workspaceRoot,
      githubToken,
      brokerOrigin: input.brokerOrigin,
      brokerToken,
    });
    await orgStub(this.env, input.orgId).setProjectBaseSnapshot({
      projectId: input.project.id,
      snapshotId: snap.snapshotId,
      snapshotImage: snap.snapshotImage,
      daemonToken: snap.daemonToken,
    });
    return { snapshotId: snap.snapshotId, snapshotImage: snap.snapshotImage };
  }

  // ── Distributed Orchestrator (per-thread containers) ──────────────────────

  async handleDistributedDelegate(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
    readonly callerThreadId?: string;
    readonly parentThreadId: string;
    readonly parentRunId?: string | null;
    readonly parentTitle?: string;
    readonly projectId: string;
    readonly task: string;
    readonly title?: string;
    readonly isolation: "shared" | "worktree";
    readonly modelSelection: unknown;
    readonly runtimeMode?: string;
    readonly interactionMode?: string;
    readonly clientRequestId?: string;
  }): Promise<{
    readonly environmentId: string;
    readonly childThreadId: string;
    readonly runId: string | null;
    readonly modelSelection: unknown;
    readonly label: string;
    readonly title: string;
  }> {
    const envId = this.readMeta().environment_id;
    const title = input.title?.trim() || input.task.slice(0, 60) || "Subagent task";
    const clientRequestId = input.clientRequestId?.trim() || null;

    if (clientRequestId) {
      const existingTask = this.ctx.storage.sql
        .exec<DistributedTaskRow>(
          `SELECT * FROM distributed_tasks WHERE parent_thread_id = ? AND client_request_id = ? LIMIT 1`,
          input.parentThreadId,
          clientRequestId,
        )
        .toArray()[0];
      if (existingTask) {
        return {
          environmentId: envId,
          childThreadId: existingTask.child_thread_id,
          runId: existingTask.child_run_id,
          modelSelection: input.modelSelection,
          label: "sandbox",
          title,
        };
      }
      const inflightKey = `${input.parentThreadId}:${clientRequestId}`;
      const inflight = this.inFlightDelegates.get(inflightKey);
      if (inflight) return inflight;
    }

    const work = (async () => {
      const parentRow = this.getThreadRow(input.parentThreadId);
      if (!parentRow || parentRow.deleted_at !== null) {
        throw new Error(`Parent thread ${input.parentThreadId} was not found.`);
      }
      const childThreadId = crypto.randomUUID();
      const isSharedCheckout = input.isolation === "shared";
      // Shared isolation runs inside the parent's sandbox checkout so edits are mutually visible.
      const childSandboxId = isSharedCheckout
        ? parentRow.sandbox_id
        : await this.resolveSandboxIdForNewThread(
            input.orgId,
            input.userId,
            childThreadId,
            input.modelSelection,
          );
      const now = Date.now();
      const rootThreadId = parentRow.root_thread_id ?? input.parentThreadId;

      this.ctx.storage.sql.exec(
        `INSERT INTO thread_registry (
           thread_id, project_id, sandbox_id, parent_thread_id, root_thread_id,
           prewarmed_only, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
        childThreadId,
        input.projectId,
        childSandboxId,
        input.parentThreadId,
        rootThreadId,
        now,
        now,
      );

      try {
        if (!isSharedCheckout) {
          await this.ensureThreadSandboxReady({
            orgId: input.orgId,
            userId: input.userId,
            threadId: childThreadId,
            projectId: input.projectId,
            sandboxId: childSandboxId,
            brokerOrigin: input.brokerOrigin,
            prewarmedOnly: false,
          });
        } else {
          const inflightParent = this.readyPromises.get(childSandboxId);
          if (inflightParent) await inflightParent;
        }

        const childBrokerToken = await mintSandboxBrokerToken(this.env, {
          orgId: input.orgId,
          userId: input.userId,
          threadId: childThreadId,
          repoFullName: null,
        });

        const launchRes = await threadComputeStub(this.env, childSandboxId).internalDaemonFetch({
          launchCtx: {
            orgId: input.orgId,
            userId: input.userId,
            environmentId: envId,
            threadId: childThreadId,
            brokerOrigin: input.brokerOrigin,
            brokerToken: childBrokerToken,
          },
          path: "/api/internal/distributed-task/launch",
          method: "POST",
          bodyJson: JSON.stringify({
            threadId: childThreadId,
            projectId: input.projectId,
            title,
            message: input.task,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode ?? "full-access",
            interactionMode: input.interactionMode ?? "default",
            delegatedFrom: {
              environmentId: envId,
              threadId: input.parentThreadId,
              title: input.parentTitle ?? "Parent thread",
            },
          }),
        });

        if (launchRes.status < 200 || launchRes.status >= 300) {
          throw new Error(
            `Failed to launch child thread in sandbox ${childSandboxId} (${launchRes.status}): ${launchRes.bodyText.slice(0, 400)}`,
          );
        }

        const launched = JSON.parse(launchRes.bodyText) as {
          runId?: string | null;
          modelSelection?: unknown;
        };

        this.ctx.storage.sql.exec(
          `INSERT INTO distributed_tasks (
             child_thread_id, parent_thread_id, parent_run_id, child_run_id, client_request_id, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
          childThreadId,
          input.parentThreadId,
          input.parentRunId ?? null,
          launched.runId ?? null,
          clientRequestId,
          now,
          now,
        );

        return {
          environmentId: envId,
          childThreadId,
          runId: launched.runId ?? null,
          modelSelection: launched.modelSelection ?? input.modelSelection,
          label: "sandbox",
          title,
        };
      } catch (err) {
        this.ctx.storage.sql.exec(`DELETE FROM thread_registry WHERE thread_id = ?`, childThreadId);
        if (!isSharedCheckout) {
          this.purgeSandboxIfUnused(childSandboxId);
        }
        throw err;
      }
    })();

    if (clientRequestId) {
      const inflightKey = `${input.parentThreadId}:${clientRequestId}`;
      this.inFlightDelegates.set(inflightKey, work);
      return work.finally(() => {
        if (this.inFlightDelegates.get(inflightKey) === work) {
          this.inFlightDelegates.delete(inflightKey);
        }
      });
    }
    return work;
  }

  async bindDistributedTask(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
    readonly parentThreadId: string;
    readonly childThreadId: string;
    readonly taskId: string;
    readonly runId?: string | null;
  }): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE distributed_tasks
       SET task_id = ?, child_run_id = COALESCE(?, child_run_id), updated_at = ?
       WHERE child_thread_id = ? AND parent_thread_id = ?`,
      input.taskId,
      input.runId ?? null,
      now,
      input.childThreadId,
      input.parentThreadId,
    );
    // If child already settled before bind arrived, immediately deliver completion to parent!
    const task = this.ctx.storage.sql
      .exec<DistributedTaskRow>(
        "SELECT * FROM distributed_tasks WHERE child_thread_id = ? AND parent_thread_id = ?",
        input.childThreadId,
        input.parentThreadId,
      )
      .toArray()[0];
    if (
      task &&
      task.settled_delivered === 0 &&
      (task.status === "completed" ||
        task.status === "failed" ||
        task.status === "cancelled" ||
        task.status === "interrupted")
    ) {
      this.ctx.waitUntil(
        this.deliverSettlementToParent({
          orgId: input.orgId,
          userId: input.userId,
          brokerOrigin: input.brokerOrigin,
          task,
        }).catch(() => {}),
      );
    }
  }

  async handleShellSync(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
    readonly threadId: string;
    readonly shell: Record<string, unknown> | null;
    readonly settledRun?: {
      readonly runId: string;
      readonly status: "completed" | "failed" | "cancelled" | "interrupted";
      readonly summary: string;
      readonly executedModel?: string;
    };
    readonly searchText?: string;
    readonly usageBuckets?: ReadonlyArray<Record<string, unknown>>;
  }): Promise<void> {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    if (input.shell) {
      const prevRow = this.getThreadRow(input.threadId);
      const wasArchived = prevRow?.archived_at !== null && prevRow?.archived_at !== undefined;
      const effectiveShell = this.applyPendingOrgOpsToShell(
        input.shell,
        prevRow?.pending_org_ops_json ?? null,
        nowIso,
      );
      const projectId = extractStringField(effectiveShell, "projectId") ?? "unknown";
      const deletedAt = effectiveShell.deletedAt ? now : null;
      const archivedAt = effectiveShell.archivedAt ? now : null;
      const sandboxId =
        prevRow?.sandbox_id ??
        (await this.resolveSandboxIdForNewThread(input.orgId, input.userId, input.threadId));
      const lineage =
        effectiveShell.lineage && typeof effectiveShell.lineage === "object"
          ? (effectiveShell.lineage as Record<string, unknown>)
          : null;
      const parentThreadId = extractStringField(lineage, "parentThreadId");
      const rootThreadId = extractStringField(lineage, "rootThreadId");
      const usageJson =
        input.usageBuckets && input.usageBuckets.length > 0
          ? JSON.stringify({
              buckets: input.usageBuckets,
              sources: [],
              timeZone: "UTC",
            })
          : null;

      this.ctx.storage.sql.exec(
        `INSERT INTO thread_registry (
           thread_id, project_id, sandbox_id, shell_json, parent_thread_id, root_thread_id,
           prewarmed_only, archived_at, search_text, usage_json, usage_tz, deleted_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           project_id = excluded.project_id,
           shell_json = excluded.shell_json,
           parent_thread_id = COALESCE(excluded.parent_thread_id, thread_registry.parent_thread_id),
           root_thread_id = COALESCE(excluded.root_thread_id, thread_registry.root_thread_id),
           prewarmed_only = 0,
           archived_at = excluded.archived_at,
           search_text = COALESCE(excluded.search_text, thread_registry.search_text),
           usage_json = COALESCE(excluded.usage_json, thread_registry.usage_json),
           usage_tz = COALESCE(excluded.usage_tz, thread_registry.usage_tz),
           deleted_at = excluded.deleted_at,
           updated_at = excluded.updated_at`,
        input.threadId,
        projectId,
        sandboxId,
        JSON.stringify(effectiveShell),
        parentThreadId,
        rootThreadId,
        archivedAt,
        input.searchText ?? null,
        usageJson,
        usageJson ? "UTC" : null,
        deletedAt,
        now,
        now,
      );

      if (deletedAt === null) {
        if (archivedAt !== null || effectiveShell.settledOverride === "settled") {
          this.requestHotbedSleep(sandboxId);
        }
        const status = extractStringField(effectiveShell, "status");
        if (status === "completed" || status === "failed") {
          const openUp = this.upstreams.get(sandboxId);
          if (openUp && !openUp.closed && openUp.ws.readyState === 1) {
            this.ctx.waitUntil(this.syncUsageFromUpstream(sandboxId, openUp).catch(() => {}));
          }
        }
      }

      if (deletedAt !== null) {
        const sequence = this.bumpShellSeq();
        this.broadcastShellItem({
          kind: "thread.removed",
          sequence,
          location: wasArchived ? "archived" : "active",
          threadId: input.threadId,
        });
        this.purgeSandboxIfUnused(sandboxId);
        this.ctx.waitUntil(
          this.handleSharedThreadDeleted(input.orgId, input.userId, input.threadId).catch(() => {}),
        );
      } else if (archivedAt !== null && !wasArchived) {
        const seqRemove = this.bumpShellSeq();
        this.broadcastShellItem({
          kind: "thread.removed",
          sequence: seqRemove,
          location: "active",
          threadId: input.threadId,
        });
        const seqArchive = this.bumpShellSeq();
        this.broadcastShellItem({
          kind: "thread.updated",
          sequence: seqArchive,
          location: "archived",
          thread: effectiveShell,
        });
      } else if (archivedAt === null && wasArchived) {
        const seqRemove = this.bumpShellSeq();
        this.broadcastShellItem({
          kind: "thread.removed",
          sequence: seqRemove,
          location: "archived",
          threadId: input.threadId,
        });
        const seqActive = this.bumpShellSeq();
        this.broadcastShellItem({
          kind: "thread.updated",
          sequence: seqActive,
          location: "active",
          thread: effectiveShell,
        });
      } else {
        const sequence = this.bumpShellSeq();
        this.broadcastShellItem({
          kind: "thread.updated",
          sequence,
          location: archivedAt !== null ? "archived" : "active",
          thread: effectiveShell,
        });
      }

      if (deletedAt === null && !isMiniOrbThreadId(input.threadId)) {
        this.ctx.waitUntil(
          this.isThreadSharedByOwner(input.orgId, input.userId, input.threadId)
            .then((shared) => {
              if (!shared) return;
              return this.syncSharedThreadShellAndFanOut({
                orgId: input.orgId,
                ownerUserId: input.userId,
                threadId: input.threadId,
                shell: effectiveShell,
                sandboxId,
                projectId,
              });
            })
            .catch(() => {}),
        );
      }
    }

    if (input.settledRun) {
      const settledSandboxId = await this.getThreadSandboxId(input.orgId, input.threadId);
      if (settledSandboxId) {
        this.forkSnapshotValid.add(settledSandboxId);
        this.ctx.waitUntil(
          threadComputeStub(this.env, settledSandboxId)
            .precacheForkSnapshot()
            .catch(() => {}),
        );
      }

      const task = this.ctx.storage.sql
        .exec<DistributedTaskRow>(
          "SELECT * FROM distributed_tasks WHERE child_thread_id = ?",
          input.threadId,
        )
        .toArray()[0];
      if (task && task.settled_delivered === 0) {
        this.ctx.storage.sql.exec(
          `UPDATE distributed_tasks
           SET status = ?, summary = ?, executed_model = ?, updated_at = ?
           WHERE child_thread_id = ?`,
          input.settledRun.status,
          input.settledRun.summary,
          input.settledRun.executedModel ?? null,
          now,
          input.threadId,
        );
        if (task.task_id) {
          const updated: DistributedTaskRow = {
            ...task,
            status: input.settledRun.status,
            summary: input.settledRun.summary,
            executed_model: input.settledRun.executedModel ?? null,
          };
          this.ctx.waitUntil(
            this.deliverSettlementToParent({
              orgId: input.orgId,
              userId: input.userId,
              brokerOrigin: input.brokerOrigin,
              task: updated,
            }).catch((err) => {
              console.warn(
                `[WorkspaceHubDO] Failed to deliver settlement for ${input.threadId} -> ${task.parent_thread_id}:`,
                err instanceof Error ? err.message : String(err),
              );
            }),
          );
        }
      }
    }
  }

  private async deliverSettlementToParent(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
    readonly task: DistributedTaskRow;
  }): Promise<void> {
    if (!input.task.task_id) return;
    const envId = this.readMeta().environment_id;
    const parentSandboxId = await this.getThreadSandboxId(input.orgId, input.task.parent_thread_id);
    if (!parentSandboxId) return;
    const parentBrokerToken = await mintSandboxBrokerToken(this.env, {
      orgId: input.orgId,
      userId: input.userId,
      threadId: input.task.parent_thread_id,
      repoFullName: null,
    });
    const res = await threadComputeStub(this.env, parentSandboxId).internalDaemonFetch({
      launchCtx: {
        orgId: input.orgId,
        userId: input.userId,
        environmentId: envId,
        threadId: input.task.parent_thread_id,
        brokerOrigin: input.brokerOrigin,
        brokerToken: parentBrokerToken,
      },
      path: "/api/internal/distributed-task/complete",
      method: "POST",
      bodyJson: JSON.stringify({
        parentThreadId: input.task.parent_thread_id,
        taskId: input.task.task_id,
        status: input.task.status,
        result: input.task.summary ?? "",
        ...(input.task.executed_model ? { executedModel: input.task.executed_model } : {}),
      }),
    });
    if (res.status >= 200 && res.status < 300) {
      this.ctx.storage.sql.exec(
        `UPDATE distributed_tasks SET settled_delivered = 1, updated_at = ? WHERE child_thread_id = ?`,
        Date.now(),
        input.task.child_thread_id,
      );
    }
  }

  async handleDistributedTaskStatus(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
    readonly childThreadId: string;
  }): Promise<{ readonly status: string | null; readonly summary: string }> {
    const task = this.ctx.storage.sql
      .exec<DistributedTaskRow>(
        "SELECT * FROM distributed_tasks WHERE child_thread_id = ?",
        input.childThreadId,
      )
      .toArray()[0];
    if (task && task.status !== "running") {
      return { status: task.status, summary: task.summary ?? "" };
    }
    const envId = this.readMeta().environment_id;
    const childSandboxId = await this.getThreadSandboxId(input.orgId, input.childThreadId);
    if (!childSandboxId) {
      return { status: "failed", summary: `Thread ${input.childThreadId} was not found.` };
    }
    const childBrokerToken = await mintSandboxBrokerToken(this.env, {
      orgId: input.orgId,
      userId: input.userId,
      threadId: input.childThreadId,
      repoFullName: null,
    });
    const res = await threadComputeStub(this.env, childSandboxId).internalDaemonFetch({
      launchCtx: {
        orgId: input.orgId,
        userId: input.userId,
        environmentId: envId,
        threadId: input.childThreadId,
        brokerOrigin: input.brokerOrigin,
        brokerToken: childBrokerToken,
      },
      path: `/api/internal/distributed-task/status?threadId=${encodeURIComponent(input.childThreadId)}`,
      method: "GET",
    });
    if (res.status !== 200) return { status: "running", summary: "" };
    const parsed = JSON.parse(res.bodyText) as { status?: string | null; summary?: string };
    return { status: parsed.status ?? "running", summary: parsed.summary ?? "" };
  }

  async handleDistributedTaskCancel(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
    readonly callerThreadId?: string;
    readonly childThreadId: string;
    readonly reason?: string;
  }): Promise<{ readonly ok: boolean; readonly status?: number; readonly error?: string }> {
    const task = this.ctx.storage.sql
      .exec<DistributedTaskRow>(
        "SELECT * FROM distributed_tasks WHERE child_thread_id = ?",
        input.childThreadId,
      )
      .toArray()[0];
    if (input.callerThreadId) {
      const authorized = task
        ? await this.isThreadInCallerSandbox(input.callerThreadId, task.parent_thread_id)
        : await this.isThreadInCallerSandbox(input.callerThreadId, input.childThreadId);
      if (!authorized) {
        return {
          ok: false,
          status: 403,
          error: "Forbidden: cannot cancel a task outside the caller sandbox.",
        };
      }
    }
    const envId = this.readMeta().environment_id;
    const childSandboxId = await this.getThreadSandboxId(input.orgId, input.childThreadId);
    if (!childSandboxId) {
      return { ok: false, status: 404, error: `Child thread ${input.childThreadId} not found.` };
    }
    const childBrokerToken = await mintSandboxBrokerToken(this.env, {
      orgId: input.orgId,
      userId: input.userId,
      threadId: input.childThreadId,
      repoFullName: null,
    });
    try {
      const res = await threadComputeStub(this.env, childSandboxId).internalDaemonFetch({
        launchCtx: {
          orgId: input.orgId,
          userId: input.userId,
          environmentId: envId,
          threadId: input.childThreadId,
          brokerOrigin: input.brokerOrigin,
          brokerToken: childBrokerToken,
        },
        path: "/api/internal/distributed-task/cancel",
        method: "POST",
        bodyJson: JSON.stringify({ threadId: input.childThreadId, reason: input.reason }),
      });
      if (res.status < 200 || res.status >= 300) {
        return {
          ok: false,
          status: 502,
          error: `Child sandbox rejected cancel (${res.status}): ${res.bodyText.slice(0, 200)}`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        status: 502,
        error: `Child sandbox cancel failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    this.ctx.storage.sql.exec(
      `UPDATE distributed_tasks SET status = 'cancelled', settled_delivered = 1, updated_at = ? WHERE child_thread_id = ?`,
      Date.now(),
      input.childThreadId,
    );
    return { ok: true };
  }

  async listDistributedThreads(input: {
    readonly orgId: string;
    readonly projectId?: string | null;
  }): Promise<{ readonly shells: ReadonlyArray<Record<string, unknown>> }> {
    const shells: Array<Record<string, unknown>> = [];
    for (const row of this.listActiveThreadRows()) {
      if (input.projectId && row.project_id !== input.projectId) continue;
      if (!row.shell_json) continue;
      try {
        shells.push(JSON.parse(row.shell_json) as Record<string, unknown>);
      } catch {
        // ignore malformed row
      }
    }
    return { shells };
  }

  async getOrbConversationSnapshot(): Promise<{
    readonly summary: string;
    readonly compactedUpToSeq: number;
    readonly compactedAt: string | null;
    readonly totalMessages: number;
    readonly messages: ReadonlyArray<{
      readonly seq: number;
      readonly id: string;
      readonly role: "user" | "assistant" | "tool";
      readonly text: string;
      readonly toolName?: string;
      readonly toolSummary?: string;
      readonly toolStatus?: "done" | "error";
      readonly createdAt: number;
      readonly provider?: "openai" | "google";
    }>;
  }> {
    const countRow = this.ctx.storage.sql
      .exec<{ readonly cnt: number }>(`SELECT COUNT(*) AS cnt FROM orb_conversation_messages`)
      .toArray()[0];
    const totalMessages = Number(countRow?.cnt ?? 0);
    const rows = this.ctx.storage.sql
      .exec<{
        readonly seq: number;
        readonly id: string;
        readonly role: string;
        readonly text: string;
        readonly tool_name: string | null;
        readonly tool_summary: string | null;
        readonly tool_status: string | null;
        readonly created_at: number;
        readonly provider: string | null;
      }>(
        `SELECT seq, id, role, text, tool_name, tool_summary, tool_status, created_at, provider
         FROM orb_conversation_messages
         ORDER BY seq DESC
         LIMIT 200`,
      )
      .toArray()
      .reverse();
    return {
      summary: "",
      compactedUpToSeq: 0,
      compactedAt: null,
      totalMessages,
      messages: rows.map((row) => ({
        seq: Number(row.seq),
        id: row.id,
        role:
          row.role === "user" || row.role === "assistant" || row.role === "tool"
            ? row.role
            : "assistant",
        text: row.text,
        ...(row.tool_name ? { toolName: row.tool_name } : {}),
        ...(row.tool_summary ? { toolSummary: row.tool_summary } : {}),
        ...(row.tool_status === "done" || row.tool_status === "error"
          ? { toolStatus: row.tool_status }
          : {}),
        createdAt: Number(row.created_at),
        ...(row.provider === "openai" || row.provider === "google"
          ? { provider: row.provider }
          : {}),
      })),
    };
  }

  async appendOrbConversation(
    entries: ReadonlyArray<{
      readonly id: string;
      readonly role: "user" | "assistant" | "tool";
      readonly text: string;
      readonly toolName?: string;
      readonly toolSummary?: string;
      readonly toolStatus?: "done" | "error";
      readonly createdAt?: number;
      readonly provider?: "openai" | "google";
    }>,
  ): Promise<void> {
    const now = Date.now();
    for (const entry of entries) {
      this.ctx.storage.sql.exec(
        `INSERT INTO orb_conversation_messages (
           id, role, text, tool_name, tool_summary, tool_status, created_at, provider
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text,
           tool_name = COALESCE(excluded.tool_name, orb_conversation_messages.tool_name),
           tool_summary = COALESCE(excluded.tool_summary, orb_conversation_messages.tool_summary),
           tool_status = COALESCE(excluded.tool_status, orb_conversation_messages.tool_status),
           provider = COALESCE(excluded.provider, orb_conversation_messages.provider)`,
        entry.id,
        entry.role,
        entry.text.slice(0, 20_000),
        entry.toolName ?? null,
        entry.toolSummary ?? null,
        entry.toolStatus ?? null,
        entry.createdAt ?? now,
        entry.provider ?? null,
      );
    }
    this.ctx.storage.sql.exec(
      `DELETE FROM orb_conversation_messages
       WHERE seq NOT IN (
         SELECT seq FROM orb_conversation_messages ORDER BY seq DESC LIMIT 2000
       )`,
    );
  }

  async searchOrbConversation(
    query: string,
    limit = 12,
  ): Promise<
    ReadonlyArray<{
      readonly seq: number;
      readonly role: string;
      readonly text: string;
      readonly toolName: string | null;
      readonly createdAt: number;
    }>
  > {
    const trimmed = query.trim();
    const bounded = Math.max(1, Math.min(30, Math.floor(limit)));
    if (!trimmed) {
      return this.ctx.storage.sql
        .exec<{
          readonly seq: number;
          readonly role: string;
          readonly text: string;
          readonly tool_name: string | null;
          readonly created_at: number;
        }>(
          `SELECT seq, role, text, tool_name, created_at
           FROM orb_conversation_messages
           ORDER BY seq DESC
           LIMIT ?`,
          bounded,
        )
        .toArray()
        .map((row) => ({
          seq: Number(row.seq),
          role: row.role,
          text: row.text.slice(0, 500),
          toolName: row.tool_name,
          createdAt: Number(row.created_at),
        }));
    }
    const pattern = `%${trimmed.toLowerCase()}%`;
    return this.ctx.storage.sql
      .exec<{
        readonly seq: number;
        readonly role: string;
        readonly text: string;
        readonly tool_name: string | null;
        readonly created_at: number;
      }>(
        `SELECT seq, role, text, tool_name, created_at
         FROM orb_conversation_messages
         WHERE LOWER(text) LIKE ? OR LOWER(COALESCE(tool_name, '')) LIKE ?
         ORDER BY seq DESC
         LIMIT ?`,
        pattern,
        pattern,
        bounded,
      )
      .toArray()
      .map((row) => ({
        seq: Number(row.seq),
        role: row.role,
        text: row.text.slice(0, 500),
        toolName: row.tool_name,
        createdAt: Number(row.created_at),
      }));
  }

  async buildOrbPromptMemory(): Promise<string> {
    const rows = this.ctx.storage.sql
      .exec<{
        readonly role: string;
        readonly text: string;
        readonly tool_name: string | null;
        readonly created_at: number;
      }>(
        `SELECT role, text, tool_name, created_at
         FROM orb_conversation_messages
         WHERE role IN ('user', 'assistant') AND LENGTH(TRIM(text)) > 0
         ORDER BY seq DESC
         LIMIT 24`,
      )
      .toArray()
      .reverse();
    if (rows.length === 0) return "";
    const lines = rows.map((row) => {
      const speaker = row.role === "user" ? "User" : "Orb";
      return `${speaker}: ${row.text.replace(/\s+/g, " ").trim().slice(0, 320)}`;
    });
    return ["Recent conversation history with this user:", ...lines].join("\n").slice(0, 6000);
  }

  async fileOrbSystemIssue(input: {
    readonly title: string;
    readonly description: string;
    readonly category: string;
    readonly severity: string;
    readonly context?: string | null;
  }): Promise<{
    readonly id: string;
    readonly title: string;
    readonly category: string;
    readonly severity: string;
    readonly createdAt: string;
  }> {
    const id = `iss-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const createdAt = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO orb_system_issues (id, title, description, category, severity, context, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.title.slice(0, 200),
      input.description.slice(0, 4000),
      input.category.slice(0, 60),
      input.severity.slice(0, 40),
      input.context ? input.context.slice(0, 2000) : null,
      createdAt,
    );
    return {
      id,
      title: input.title,
      category: input.category,
      severity: input.severity,
      createdAt,
    };
  }

  async listOrbSystemIssues(
    limit = 20,
    category?: string | null,
  ): Promise<
    ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly description: string;
      readonly category: string;
      readonly severity: string;
      readonly context: string | null;
      readonly createdAt: string;
    }>
  > {
    const bounded = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = category
      ? this.ctx.storage.sql
          .exec<{
            readonly id: string;
            readonly title: string;
            readonly description: string;
            readonly category: string;
            readonly severity: string;
            readonly context: string | null;
            readonly created_at: string;
          }>(
            `SELECT id, title, description, category, severity, context, created_at
             FROM orb_system_issues
             WHERE category = ?
             ORDER BY created_at DESC
             LIMIT ?`,
            category,
            bounded,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<{
            readonly id: string;
            readonly title: string;
            readonly description: string;
            readonly category: string;
            readonly severity: string;
            readonly context: string | null;
            readonly created_at: string;
          }>(
            `SELECT id, title, description, category, severity, context, created_at
             FROM orb_system_issues
             ORDER BY created_at DESC
             LIMIT ?`,
            bounded,
          )
          .toArray();
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      category: row.category,
      severity: row.severity,
      context: row.context,
      createdAt: row.created_at,
    }));
  }

  async listDistributedProjects(input: {
    readonly orgId: string;
  }): Promise<{ readonly projects: ReadonlyArray<Record<string, unknown>> }> {
    const orgProjects = await orgStub(this.env, input.orgId).listProjects(false);
    return { projects: orgProjects.map(projectToShell) };
  }

  async searchDistributedThreads(input: {
    readonly query: string;
    readonly projectId?: string | null;
    readonly limit?: number;
  }): Promise<{
    readonly matches: ReadonlyArray<Record<string, unknown>>;
    readonly threads: ReadonlyArray<Record<string, unknown>>;
  }> {
    const query = input.query.trim().toLowerCase();
    const limit = Math.max(1, Math.min(100, input.limit ?? 50));
    const matches: Array<Record<string, unknown>> = [];
    const threads: Array<Record<string, unknown>> = [];
    for (const row of this.listActiveThreadRows()) {
      if (input.projectId && row.project_id !== input.projectId) continue;
      if (!row.shell_json) continue;
      try {
        const shell = JSON.parse(row.shell_json) as Record<string, unknown>;
        const title = String(shell.title ?? "");
        const searchBody = row.search_text ?? "";
        const titleMatched = !query || title.toLowerCase().includes(query);
        const bodyIdx = query && !titleMatched ? searchBody.toLowerCase().indexOf(query) : -1;
        if (titleMatched || bodyIdx >= 0) {
          let snippet = title.slice(0, 240);
          if (!titleMatched && bodyIdx >= 0) {
            const start = Math.max(0, bodyIdx - 60);
            const end = Math.min(searchBody.length, bodyIdx + query.length + 140);
            snippet = searchBody.slice(start, end).replace(/\s+/g, " ").trim();
          }
          threads.push(shell);
          matches.push({
            threadId: row.thread_id,
            projectId: row.project_id,
            title,
            snippet,
            updatedAt: typeof shell.updatedAt === "string" ? shell.updatedAt : null,
          });
        }
      } catch {
        // skip malformed row
      }
    }
    return { matches: matches.slice(0, limit), threads: threads.slice(0, limit) };
  }

  async organizeDistributedThread(input: {
    readonly orgId: string;
    readonly userId?: string;
    readonly brokerOrigin?: string;
    readonly threadId: string;
    readonly commandType: string;
    readonly payload?: Record<string, unknown>;
  }): Promise<{
    readonly ok: boolean;
    readonly error?: string;
    readonly persistentIdentity?: PersistentThreadIdentity | null;
  }> {
    const row = this.getThreadRow(input.threadId);
    if (!row || row.deleted_at !== null) {
      return { ok: false, error: `Thread ${input.threadId} was not found.` };
    }
    const payload = input.payload ?? {};
    const applied = this.applyHubThreadOrganization(input.threadId, input.commandType, payload);
    if (!applied) {
      return { ok: false, error: `Unsupported organize command '${input.commandType}'.` };
    }
    let resolvedPersistentIdentity: PersistentThreadIdentity | null | undefined;
    if (input.commandType === "thread.persistent-identity.set") {
      const updatedRow = this.getThreadRow(input.threadId);
      if (updatedRow?.shell_json) {
        try {
          const parsedShell = JSON.parse(updatedRow.shell_json) as Record<string, unknown>;
          const decoded = decodePersistentThreadIdentityOption(parsedShell.persistentIdentity);
          resolvedPersistentIdentity = decoded._tag === "Some" ? decoded.value : null;
        } catch {
          resolvedPersistentIdentity = null;
        }
      }
    }
    const openUpstream = this.upstreams.get(row.sandbox_id);
    if (openUpstream && !openUpstream.closed && openUpstream.ws.readyState === 1) {
      this.ctx.waitUntil(
        this.callUpstreamRpcOnce(openUpstream, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: input.commandType,
          commandId: `cmd:mcp-org:${crypto.randomUUID()}`,
          threadId: input.threadId,
          ...payload,
        }).catch(() => {
          this.enqueuePendingOrgOp(input.threadId, input.commandType, payload);
        }),
      );
    } else if (input.commandType !== "thread.delete") {
      this.enqueuePendingOrgOp(input.threadId, input.commandType, payload);
    } else {
      const remaining = this.ctx.storage.sql
        .exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM thread_registry WHERE sandbox_id = ? AND deleted_at IS NULL`,
          row.sandbox_id,
        )
        .toArray()[0];
      if ((remaining?.count ?? 0) > 0) {
        this.enqueuePendingOrgOp(input.threadId, input.commandType, payload);
      }
    }
    if (input.commandType === "thread.delete") {
      this.purgeSandboxIfUnused(row.sandbox_id);
    }
    return {
      ok: true,
      ...(resolvedPersistentIdentity !== undefined
        ? { persistentIdentity: resolvedPersistentIdentity }
        : {}),
    };
  }

  async launchDistributedThread(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
    readonly projectId: string;
    readonly title: string;
    readonly prompt?: string | null;
    readonly attachments?: ReadonlyArray<unknown>;
    readonly outputSchema?: unknown;
    readonly linkOrigin?: Record<string, unknown>;
    readonly delegatedFrom?: Record<string, unknown>;
    readonly workflowRun?: Record<string, unknown>;
    readonly createdBy?: string;
    readonly creationSource?: string;
    readonly modelSelection?: Record<string, unknown>;
    readonly runtimeMode?: string;
    readonly interactionMode?: string;
    readonly workspaceStrategy?: Record<string, unknown>;
  }): Promise<{
    readonly threadId: string;
    readonly environmentId: string;
    readonly title: string;
  }> {
    const envId = this.readMeta().environment_id;
    const threadId = crypto.randomUUID();
    const sandboxId = await this.resolveSandboxIdForNewThread(
      input.orgId,
      input.userId,
      threadId,
      input.modelSelection,
    );
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO thread_registry (thread_id, project_id, sandbox_id, prewarmed_only, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?)`,
      threadId,
      input.projectId,
      sandboxId,
      now,
      now,
    );
    try {
      await this.ensureThreadSandboxReady({
        orgId: input.orgId,
        userId: input.userId,
        threadId,
        projectId: input.projectId,
        sandboxId,
        brokerOrigin: input.brokerOrigin,
        prewarmedOnly: false,
      });
      const brokerToken = await mintSandboxBrokerToken(this.env, {
        orgId: input.orgId,
        userId: input.userId,
        threadId,
        repoFullName: null,
      });
      const upstream = await this.getOrOpenUpstream(sandboxId, {
        orgId: input.orgId,
        userId: input.userId,
        brokerOrigin: input.brokerOrigin,
        brokerToken,
        threadId,
      });
      await upstream.ready;
      const launchPayload: Record<string, unknown> = {
        commandId: `cmd:mcp-launch:${crypto.randomUUID()}`,
        threadId,
        projectId: input.projectId,
        title: input.title,
        modelSelection:
          input.modelSelection ??
          (isDurablePiSandboxId(sandboxId)
            ? {
                provider: "pi",
                providerInstanceId: "pi",
                instanceId: "pi",
                model: DURABLE_PI_DEFAULT_MODEL_SLUG,
              }
            : {
                provider: "opencode",
                providerInstanceId: "opencode",
                model: "workers-ai/@cf/zai-org/glm-4.7-flash",
              }),
        runtimeMode: input.runtimeMode ?? "auto",
        interactionMode: input.interactionMode ?? "default",
        workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
        ...(input.linkOrigin ? { linkOrigin: input.linkOrigin } : {}),
        ...(input.delegatedFrom ? { delegatedFrom: input.delegatedFrom } : {}),
        ...(input.workflowRun ? { workflowRun: input.workflowRun } : {}),
        ...(input.createdBy ? { createdBy: input.createdBy } : {}),
        ...(input.creationSource ? { creationSource: input.creationSource } : {}),
      };
      const hasPrompt = Boolean(input.prompt?.trim());
      const hasAttachments = Array.isArray(input.attachments) && input.attachments.length > 0;
      if (hasPrompt || hasAttachments) {
        launchPayload.initialMessage = {
          text: input.prompt?.trim() ?? "",
          attachments: hasAttachments ? input.attachments : [],
          ...(input.outputSchema !== undefined ? { outputSchema: input.outputSchema } : {}),
        };
      }
      if (hasAttachments) {
        await this.materializePayloadAttachments(sandboxId, threadId, launchPayload);
      }
      const launched = (await this.callUpstreamRpcOnce(
        upstream,
        ORCHESTRATION_V2_WS_METHODS.launchThread,
        launchPayload,
      )) as { threadId?: string } | null;
      const finalId = launched?.threadId ?? threadId;
      return { threadId: finalId, environmentId: envId, title: input.title };
    } catch (err) {
      this.ctx.storage.sql.exec(`DELETE FROM thread_registry WHERE thread_id = ?`, threadId);
      this.purgeSandboxIfUnused(sandboxId);
      throw err;
    }
  }

  async forkThreadIntoNewSandbox(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly sourceThreadId: string;
    readonly sourceOwnerUserId: string;
    readonly brokerOrigin: string;
  }): Promise<{ readonly threadId: string }> {
    const isCrossUser = input.sourceOwnerUserId !== input.userId;
    const newThreadId = crypto.randomUUID();
    const newSandboxId = await this.resolveSandboxIdForNewThread(
      input.orgId,
      input.userId,
      newThreadId,
    );
    const now = Date.now();

    if (isCrossUser) {
      // Cross-user forks never clone the source user's container snapshot (protects owner secrets/files).
      const ownerHub = workspaceHubStub(
        this.env,
        hubIdForUserOrg(input.orgId, input.sourceOwnerUserId),
      );
      const exported = await ownerHub.exportSharedThreadSummaryForFork(input.sourceThreadId);
      if (!exported) {
        throw new Error(`Shared thread ${input.sourceThreadId} is no longer available.`);
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO thread_registry (thread_id, project_id, sandbox_id, parent_thread_id, root_thread_id, prewarmed_only, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
        newThreadId,
        exported.projectId,
        newSandboxId,
        input.sourceThreadId,
        input.sourceThreadId,
        now,
        now,
      );
      try {
        await this.ensureThreadSandboxReady({
          orgId: input.orgId,
          userId: input.userId,
          threadId: newThreadId,
          projectId: exported.projectId,
          sandboxId: newSandboxId,
          brokerOrigin: input.brokerOrigin,
          prewarmedOnly: false,
        });
        const brokerToken = await mintSandboxBrokerToken(this.env, {
          orgId: input.orgId,
          userId: input.userId,
          threadId: newThreadId,
          repoFullName: null,
        });
        const upstream = await this.getOrOpenUpstream(newSandboxId, {
          orgId: input.orgId,
          userId: input.userId,
          brokerOrigin: input.brokerOrigin,
          brokerToken,
          threadId: newThreadId,
        });
        await upstream.ready;
        let parsedModelSelection: unknown = null;
        if (exported.modelSelectionJson) {
          try {
            parsedModelSelection = JSON.parse(exported.modelSelectionJson);
          } catch {
            parsedModelSelection = null;
          }
        }
        await this.callUpstreamRpcOnce(upstream, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "thread.create",
          commandId: crypto.randomUUID(),
          threadId: newThreadId,
          projectId: exported.projectId,
          title: `${exported.title} (fork)`,
          modelSelection: parsedModelSelection ?? {
            provider: "opencode",
            providerInstanceId: "opencode",
            model: "workers-ai/@cf/zai-org/glm-4.7-flash",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: exported.branch ?? "main",
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        if (exported.transcriptSummary) {
          await this.callUpstreamRpcOnce(upstream, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
            type: "next-turn-message.enqueue",
            commandId: crypto.randomUUID(),
            threadId: newThreadId,
            messageId: crypto.randomUUID(),
            text: exported.transcriptSummary,
            coalesceKey: `fork-context:${input.sourceThreadId}`,
            createdBy: "user",
            creationSource: "server",
          }).catch(() => {});
        }
        await this.syncForkedShellFromSandbox(
          newSandboxId,
          newThreadId,
          input.orgId,
          input.userId,
          input.brokerOrigin,
          brokerToken,
        );
        return { threadId: newThreadId };
      } catch (err) {
        this.ctx.storage.sql.exec(`DELETE FROM thread_registry WHERE thread_id = ?`, newThreadId);
        this.purgeSandboxIfUnused(newSandboxId);
        throw err;
      }
    }

    const sourceRow = this.getThreadRow(input.sourceThreadId);
    if (!sourceRow || sourceRow.deleted_at !== null) {
      throw new Error(`Source thread ${input.sourceThreadId} was not found.`);
    }
    const sourceSandboxId = sourceRow.sandbox_id;
    const forkSnapshot = await threadComputeStub(this.env, sourceSandboxId).snapshotForFork(
      this.forkSnapshotValid.has(sourceSandboxId),
    );
    const projectId = sourceRow.project_id;
    this.ctx.storage.sql.exec(
      `INSERT INTO thread_registry (thread_id, project_id, sandbox_id, parent_thread_id, root_thread_id, prewarmed_only, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      newThreadId,
      projectId,
      newSandboxId,
      input.sourceThreadId,
      sourceRow.root_thread_id ?? input.sourceThreadId,
      now,
      now,
    );
    try {
      await this.ensureThreadSandboxReady({
        orgId: input.orgId,
        userId: input.userId,
        threadId: newThreadId,
        projectId,
        sandboxId: newSandboxId,
        brokerOrigin: input.brokerOrigin,
        prewarmedOnly: false,
        forkSnapshot,
      });
      const brokerToken = await mintSandboxBrokerToken(this.env, {
        orgId: input.orgId,
        userId: input.userId,
        threadId: newThreadId,
        repoFullName: null,
      });
      const upstream = await this.getOrOpenUpstream(newSandboxId, {
        orgId: input.orgId,
        userId: input.userId,
        brokerOrigin: input.brokerOrigin,
        brokerToken,
        threadId: newThreadId,
      });
      await upstream.ready;
      await this.callUpstreamRpcOnce(upstream, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
        type: "thread.fork",
        commandId: crypto.randomUUID(),
        sourceThreadId: input.sourceThreadId,
        targetThreadId: newThreadId,
        sourcePoint: { type: "latest_stable" },
        createdBy: "user",
        creationSource: "web",
      });
      await this.syncForkedShellFromSandbox(
        newSandboxId,
        newThreadId,
        input.orgId,
        input.userId,
        input.brokerOrigin,
        brokerToken,
      );
      return { threadId: newThreadId };
    } catch (err) {
      this.ctx.storage.sql.exec(`DELETE FROM thread_registry WHERE thread_id = ?`, newThreadId);
      this.purgeSandboxIfUnused(newSandboxId);
      throw err;
    }
  }

  private async syncForkedShellFromSandbox(
    sandboxId: string,
    threadId: string,
    orgId: string,
    userId: string,
    brokerOrigin: string,
    brokerToken: string,
  ): Promise<void> {
    const shellRes = await threadComputeStub(this.env, sandboxId).fetch(
      new Request("https://sandbox.internal/api/orchestration/shell", {
        headers: {
          "x-dockyard-org-id": orgId,
          "x-dockyard-user-id": userId,
          "x-dockyard-environment-id": this.readMeta().environment_id,
          "x-dockyard-thread-id": threadId,
          "x-dockyard-broker-origin": brokerOrigin,
          "x-dockyard-broker-token": brokerToken,
        },
      }),
    );
    const snap = shellRes.ok
      ? ((await shellRes.json().catch(() => null)) as {
          threads?: ReadonlyArray<Record<string, unknown>>;
        } | null)
      : null;
    const forkedShell = snap?.threads?.find((t) => extractStringField(t, "id") === threadId);
    if (forkedShell) {
      await this.handleShellSync({
        orgId,
        userId,
        brokerOrigin,
        threadId,
        shell: forkedShell,
      });
    }
  }

  private requestHotbedSleep(sandboxId: string): void {
    if (isDurablePiSandboxId(sandboxId)) return;
    this.ctx.waitUntil(
      sandboxVmStub(this.env, sandboxId)
        .requestHotbedSleep()
        .catch(() => {
          emitLog("warn", "dockyard.hub.hotbed_sleep_request_failed", { sandboxId });
        }),
    );
  }

  private purgeSandboxIfUnused(sandboxId: string): void {
    const remaining = this.ctx.storage.sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM thread_registry WHERE sandbox_id = ? AND deleted_at IS NULL`,
        sandboxId,
      )
      .toArray()[0];
    if ((remaining?.count ?? 0) > 0) return;
    for (const c of this.clients) {
      if (c.activeThreadId) {
        const activeRow = this.getThreadRow(c.activeThreadId);
        if (!activeRow || activeRow.deleted_at !== null || activeRow.sandbox_id === sandboxId) {
          c.activeThreadId = null;
        }
      }
    }
    const up = this.upstreams.get(sandboxId);
    if (up) {
      up.closed = true;
      try {
        up.ws.close(1000, "Thread deleted");
      } catch {
        // ignore
      }
      this.upstreams.delete(sandboxId);
    }
    this.forkSnapshotValid.delete(sandboxId);
    this.ctx.waitUntil(
      threadComputeStub(this.env, sandboxId)
        .destroyAndPurge()
        .catch(() => {}),
    );
  }

  private async syncUsageFromUpstream(
    sandboxId: string,
    conn: UpstreamConnection,
    timeZone = "UTC",
  ): Promise<void> {
    if (conn.closed || conn.ws.readyState !== 1) return;
    const summary = (await this.callUpstreamRpcOnce(conn, WS_METHODS.serverGetUsageSummary, {
      sinceDay: "2020-01-01",
      untilDay: "2099-12-31",
      timeZone,
    })) as {
      buckets?: ReadonlyArray<Record<string, unknown>>;
      sources?: ReadonlyArray<Record<string, unknown>>;
    } | null;
    const buckets = Array.isArray(summary?.buckets) ? summary.buckets : [];
    const sources = Array.isArray(summary?.sources) ? summary.sources : [];
    if (buckets.length === 0 && sources.length === 0) return;
    const canonical = this.ctx.storage.sql
      .exec<{ thread_id: string }>(
        `SELECT thread_id FROM thread_registry WHERE sandbox_id = ? ORDER BY created_at ASC LIMIT 1`,
        sandboxId,
      )
      .toArray()[0];
    if (!canonical) return;
    this.ctx.storage.sql.exec(
      `UPDATE thread_registry SET usage_json = NULL, usage_tz = NULL WHERE sandbox_id = ? AND thread_id != ?`,
      sandboxId,
      canonical.thread_id,
    );
    this.ctx.storage.sql.exec(
      `UPDATE thread_registry SET usage_json = ?, usage_tz = ?, updated_at = ? WHERE thread_id = ?`,
      JSON.stringify({ buckets, sources, timeZone }),
      timeZone,
      Date.now(),
      canonical.thread_id,
    );
  }

  private aggregateHubUsageSummary(input: {
    readonly sinceDay: string;
    readonly untilDay: string;
    readonly timeZone: string;
    readonly resolution?: "day" | "hour";
    readonly sinceTime?: string | null;
    readonly untilTime?: string | null;
    readonly modelFilter?: {
      readonly include?: ReadonlyArray<{ readonly provider?: string; readonly model?: string }>;
      readonly exclude?: ReadonlyArray<{ readonly provider?: string; readonly model?: string }>;
    } | null;
    readonly liveOverrides?: ReadonlyMap<
      string,
      {
        readonly buckets: ReadonlyArray<Record<string, unknown>>;
        readonly sources: ReadonlyArray<Record<string, unknown>>;
      }
    >;
  }): Record<string, unknown> {
    const rows = this.ctx.storage.sql
      .exec<{
        thread_id: string;
        sandbox_id: string;
        usage_json: string | null;
        usage_tz: string | null;
      }>(
        `SELECT thread_id, sandbox_id, usage_json, usage_tz FROM thread_registry WHERE usage_json IS NOT NULL`,
      )
      .toArray();
    const seenSandboxes = new Set<string>();
    const sessionsByProvider = new Map<string, number>();
    const byKey = new Map<
      string,
      {
        day: string;
        hourStart?: string;
        provider: string;
        model: string;
        totals: {
          uncachedInputTokens: number;
          cachedInputTokens: number;
          cacheCreationTokens: number;
          outputTokens: number;
          reasoningTokens: number;
        };
        costUsd: number;
        cacheSavingsUsd: number;
        costSource: string;
        records: number;
        unpricedRecords: number;
        sessions: number;
      }
    >();
    const sinceTimeMs = input.sinceTime ? Date.parse(input.sinceTime) : NaN;
    const untilTimeMs = input.untilTime ? Date.parse(input.untilTime) : NaN;
    const isHourly = input.resolution === "hour";

    const ingestSandbox = (
      sandboxId: string,
      buckets: ReadonlyArray<Record<string, unknown>>,
      sources: ReadonlyArray<Record<string, unknown>>,
    ) => {
      seenSandboxes.add(sandboxId);
      const sourceProvidersSeen = new Set<string>();
      for (const s of sources) {
        const fp =
          s.fingerprint && typeof s.fingerprint === "object"
            ? (s.fingerprint as Record<string, unknown>)
            : null;
        const provider = typeof fp?.provider === "string" ? fp.provider : null;
        const distinct = Number(s.distinctSessions ?? 0);
        if (provider && Number.isFinite(distinct)) {
          sourceProvidersSeen.add(provider);
          sessionsByProvider.set(provider, (sessionsByProvider.get(provider) ?? 0) + distinct);
        }
      }
      const fallbackMaxSessionsByProvider = new Map<string, number>();
      for (const b of buckets) {
        const day = typeof b.day === "string" ? b.day : "";
        if (!day || day < input.sinceDay || day > input.untilDay) continue;
        const hourStart = typeof b.hourStart === "string" ? b.hourStart : undefined;
        if (isHourly && !hourStart) continue;
        if (hourStart) {
          const tMs = Date.parse(hourStart);
          if (Number.isFinite(sinceTimeMs) && Number.isFinite(tMs) && tMs < sinceTimeMs) continue;
          if (Number.isFinite(untilTimeMs) && Number.isFinite(tMs) && tMs > untilTimeMs) continue;
        }
        const provider = typeof b.provider === "string" ? b.provider : "opencode";
        const model = typeof b.model === "string" ? b.model : "unknown";
        if (!matchesUsageModelFilter(provider, model, input.modelFilter ?? null)) continue;
        const key = `${day}|${hourStart ?? ""}|${provider}|${model}`;
        const totals = (b.totals ?? {}) as Record<string, unknown>;
        const existing = byKey.get(key) ?? {
          day,
          ...(hourStart ? { hourStart } : {}),
          provider,
          model,
          totals: {
            uncachedInputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          costUsd: 0,
          cacheSavingsUsd: 0,
          costSource: typeof b.costSource === "string" ? b.costSource : "unpriced",
          records: 0,
          unpricedRecords: 0,
          sessions: 0,
        };
        const bSessions = Number(b.sessions ?? 1);
        existing.totals.uncachedInputTokens += Number(totals.uncachedInputTokens ?? 0);
        existing.totals.cachedInputTokens += Number(totals.cachedInputTokens ?? 0);
        existing.totals.cacheCreationTokens += Number(totals.cacheCreationTokens ?? 0);
        existing.totals.outputTokens += Number(totals.outputTokens ?? 0);
        existing.totals.reasoningTokens += Number(totals.reasoningTokens ?? 0);
        existing.costUsd += Number(b.costUsd ?? 0);
        existing.cacheSavingsUsd += Number(b.cacheSavingsUsd ?? 0);
        existing.records += Number(b.records ?? 1);
        existing.unpricedRecords += Number(b.unpricedRecords ?? 0);
        existing.sessions += bSessions;
        byKey.set(key, existing);
        if (!sourceProvidersSeen.has(provider)) {
          fallbackMaxSessionsByProvider.set(
            provider,
            Math.max(fallbackMaxSessionsByProvider.get(provider) ?? 0, bSessions),
          );
        }
      }
      for (const [provider, maxSess] of fallbackMaxSessionsByProvider) {
        sessionsByProvider.set(provider, (sessionsByProvider.get(provider) ?? 0) + maxSess);
      }
    };

    if (input.liveOverrides) {
      for (const [sandboxId, live] of input.liveOverrides) {
        ingestSandbox(sandboxId, live.buckets, live.sources);
      }
    }

    for (const row of rows) {
      if (!row.usage_json || seenSandboxes.has(row.sandbox_id)) continue;
      if (isHourly) continue;
      try {
        const parsed = JSON.parse(row.usage_json);
        if (Array.isArray(parsed)) {
          ingestSandbox(row.sandbox_id, parsed as Array<Record<string, unknown>>, []);
        } else if (parsed && typeof parsed === "object") {
          const obj = parsed as {
            buckets?: ReadonlyArray<Record<string, unknown>>;
            sources?: ReadonlyArray<Record<string, unknown>>;
          };
          ingestSandbox(
            row.sandbox_id,
            Array.isArray(obj.buckets) ? obj.buckets : [],
            Array.isArray(obj.sources) ? obj.sources : [],
          );
        }
      } catch {
        continue;
      }
    }

    const envId = this.readMeta().environment_id;
    const totalSessions = [...sessionsByProvider.values()].reduce((acc, n) => acc + n, 0);
    const sourceEntries =
      sessionsByProvider.size > 0
        ? [...sessionsByProvider.entries()].map(([provider, distinctSessions]) => ({
            fingerprint: {
              hostId: envId,
              provider,
              resolvedHomePath: "/workspace",
              volumeId: "dockyard7-hub",
            },
            status: "ok",
            scannedFiles: seenSandboxes.size,
            skippedFiles: 0,
            malformedRecords: 0,
            distinctSessions,
            message: null,
          }))
        : [
            {
              fingerprint: {
                hostId: envId,
                provider: "opencode",
                resolvedHomePath: "/workspace",
                volumeId: "dockyard7-hub",
              },
              status: "ok",
              scannedFiles: seenSandboxes.size,
              skippedFiles: 0,
              malformedRecords: 0,
              distinctSessions: totalSessions,
              message: null,
            },
          ];
    return {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: new Date().toISOString(),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      ...(input.modelFilter ? { modelFilter: input.modelFilter } : {}),
      buckets: [...byKey.values()],
      sources: sourceEntries,
      pricing: {
        status: "cached",
        source: "dockyard7-hub",
        fetchedAt: new Date().toISOString(),
        knownModels: byKey.size,
      },
      scanDurationMs: 1,
    };
  }

  async handleDistributedThreadRpc(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly brokerOrigin: string;
    readonly callerThreadId?: string;
    readonly targetThreadId: string;
    readonly method:
      | "readThread"
      | "sendToThread"
      | "interruptThread"
      | "waitForThread"
      | "updateThreadMetadata";
    readonly input: unknown;
    readonly senderThread?: unknown;
    readonly callerScope?: Record<string, unknown>;
  }): Promise<unknown> {
    const envId = this.readMeta().environment_id;
    const row = this.getThreadRow(input.targetThreadId);
    if (!row || row.deleted_at !== null) {
      return { code: "not_found", error: `Thread ${input.targetThreadId} was not found.` };
    }
    const targetSandboxId = row.sandbox_id;
    if (
      input.method === "sendToThread" ||
      input.method === "interruptThread" ||
      input.method === "updateThreadMetadata"
    ) {
      this.forkSnapshotValid.delete(targetSandboxId);
      this.ctx.waitUntil(
        threadComputeStub(this.env, targetSandboxId)
          .invalidateForkSnapshot()
          .catch(() => {}),
      );
    }
    const brokerToken = await mintSandboxBrokerToken(this.env, {
      orgId: input.orgId,
      userId: input.userId,
      threadId: input.targetThreadId,
      repoFullName: null,
    });
    const res = await threadComputeStub(this.env, targetSandboxId).internalDaemonFetch({
      launchCtx: {
        orgId: input.orgId,
        userId: input.userId,
        environmentId: envId,
        threadId: input.targetThreadId,
        brokerOrigin: input.brokerOrigin,
        brokerToken,
      },
      path: "/api/internal/distributed-mcp/invoke",
      method: "POST",
      bodyJson: JSON.stringify({
        method: input.method,
        input: input.input,
        ...(input.senderThread ? { senderThread: input.senderThread } : {}),
        ...(input.callerThreadId ? { callerThreadId: input.callerThreadId } : {}),
        ...(input.callerScope ? { callerScope: input.callerScope } : {}),
      }),
    });
    try {
      return JSON.parse(res.bodyText);
    } catch {
      return {
        code: "orchestration_error",
        error: `Distributed MCP ${input.method} failed (${res.status}): ${res.bodyText.slice(0, 300)}`,
      };
    }
  }

  // ── Cached ServerConfig Bootstrap ─────────────────────────────────────────

  private async buildFallbackServerConfig(meta: HubMetaRow): Promise<Record<string, unknown>> {
    const appName = this.env.APP_DISPLAY_NAME ?? "dockyard 7";
    const base = buildEdgeFallbackServerConfig({
      environmentId: meta.environment_id,
      label: appName,
      cachedSettingsJson: meta.cached_settings_json,
      keybindingsJson: meta.keybindings_json,
    });
    const piProvider = await buildDurablePiServerProvider({});
    return mergeDurablePiProviderIntoServerConfig(base, piProvider);
  }

  private async fetchAndCacheServerConfig(
    ctx: { readonly orgId: string; readonly userId: string; readonly brokerOrigin: string },
    refreshProviders = false,
    refreshPayload?: Record<string, unknown> | null,
  ): Promise<Record<string, unknown>> {
    const meta = this.readMeta();
    const orgBackend = await resolveOrgSandboxBackend(this.env, ctx.orgId).catch(() => null);
    const configVersionKey = `${OPENCODE_CATALOG_VERSION}:pi-deepseek-v4.1-flash:${orgBackend?.backend ?? "vm"}`;

    if (orgBackend?.backend === "durable-pi") {
      if (
        !refreshProviders &&
        meta.cached_server_config_json &&
        meta.cached_server_config_version === configVersionKey
      ) {
        try {
          const cached = JSON.parse(meta.cached_server_config_json) as Record<string, unknown>;
          if (meta.cached_settings_json) {
            try {
              cached.settings = ensureDurablePiEnabledInSettingsRecord(
                JSON.parse(meta.cached_settings_json),
              );
            } catch {}
          } else if (cached.settings !== undefined) {
            cached.settings = ensureDurablePiEnabledInSettingsRecord(cached.settings);
          }
          if (meta.keybindings_json) {
            try {
              const rawRules = JSON.parse(meta.keybindings_json) as ReadonlyArray<KeybindingRule>;
              if (Array.isArray(rawRules)) {
                cached.keybindings = mergeWithDefaultKeybindings(
                  compileResolvedKeybindingsConfig(rawRules),
                );
              }
            } catch {}
          }
          const piProvider = await buildDurablePiServerProvider({});
          return mergeDurablePiProviderIntoServerConfig(cached, piProvider);
        } catch {
          // fall through to rebuild at the edge
        }
      }
      const connectedCredentials = await orgMemberStub(this.env, ctx.orgId, ctx.userId)
        .listProviderStatuses(ctx.userId)
        .catch(() => []);
      const config = await buildDurablePiServerConfig({
        environmentId: meta.environment_id,
        label: this.env.APP_DISPLAY_NAME ?? "dockyard 7",
        connectedCredentials,
        cachedSettingsJson: meta.cached_settings_json,
        keybindingsJson: meta.keybindings_json,
      });
      this.ctx.storage.sql.exec(
        `UPDATE hub_meta SET cached_server_config_json = ?, cached_server_config_version = ?, updated_at = ? WHERE id = 'primary'`,
        JSON.stringify(config),
        configVersionKey,
        Date.now(),
      );
      if (refreshProviders) {
        this.broadcastConfigSnapshot(config);
      }
      return config;
    }

    if (
      !refreshProviders &&
      meta.cached_server_config_json &&
      meta.cached_server_config_version === configVersionKey
    ) {
      try {
        const cached = JSON.parse(meta.cached_server_config_json) as Record<string, unknown>;
        if (meta.cached_settings_json) {
          try {
            cached.settings = ensureDurablePiEnabledInSettingsRecord(
              JSON.parse(meta.cached_settings_json),
            );
          } catch {}
        } else if (cached.settings !== undefined) {
          cached.settings = ensureDurablePiEnabledInSettingsRecord(cached.settings);
        }
        if (meta.keybindings_json) {
          try {
            const rawRules = JSON.parse(meta.keybindings_json) as ReadonlyArray<KeybindingRule>;
            if (Array.isArray(rawRules)) {
              cached.keybindings = mergeWithDefaultKeybindings(
                compileResolvedKeybindingsConfig(rawRules),
              );
            }
          } catch {}
        }
        const piProvider = await buildDurablePiServerProvider({});
        return mergeDurablePiProviderIntoServerConfig(cached, piProvider);
      } catch {
        // fall through to re-fetch
      }
    }

    const startOrReuseProbe = (): Promise<Record<string, unknown>> => {
      if (!refreshProviders && this.configBootstrapPromise) {
        return this.configBootstrapPromise as Promise<Record<string, unknown>>;
      }
      const probe = (async () => {
        // Prefer an already-open healthy VM thread sandbox (skip Durable Pi DOs which only know Pi);
        // otherwise use a short-lived probe sandbox.
        let existingSandboxId: string | null = null;
        for (const [sid, conn] of this.upstreams) {
          if (
            !conn.isForeign &&
            !isDurablePiSandboxId(sid) &&
            !conn.closed &&
            conn.ws.readyState === 1
          ) {
            existingSandboxId = sid;
            break;
          }
        }
        const probeSandboxId = existingSandboxId ?? vmIdForProviderProbe(ctx.orgId, ctx.userId);
        const brokerToken = await mintSandboxBrokerToken(this.env, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          threadId: "config-probe",
          repoFullName: null,
        });

        if (!existingSandboxId) {
          await sandboxVmStub(this.env, probeSandboxId).prepareThreadSandbox({
            orgId: ctx.orgId,
            userId: ctx.userId,
            threadId: "config-probe",
            environmentId: meta.environment_id,
            projectId: null,
            projectTitle: null,
            repoFullName: null,
            defaultBranch: null,
            workspaceRoot: null,
            githubToken: null,
            baseSnapshotId: null,
            baseSnapshotImage: null,
            cachedSettingsJson: meta.cached_settings_json,
            cachedKeybindingsJson: meta.keybindings_json,
            prewarmedOnly: true,
            brokerOrigin: ctx.brokerOrigin,
            brokerToken,
          });
        }

        const upstreamCtx = {
          orgId: ctx.orgId,
          userId: ctx.userId,
          brokerOrigin: ctx.brokerOrigin,
          brokerToken,
          threadId: null,
        };
        let upstream = await this.getOrOpenUpstream(probeSandboxId, upstreamCtx);
        await upstream.ready;

        const runConfigProbe = async (conn: UpstreamConnection) => {
          if (refreshProviders) {
            const probePayload =
              refreshPayload && Object.keys(refreshPayload).length > 0
                ? refreshPayload
                : { refreshModels: true, reloadSecrets: true };
            await this.callUpstreamRpcOnce(
              conn,
              WS_METHODS.serverRefreshProviders,
              probePayload,
            ).catch(() => {});
          }
          return (await this.callUpstreamRpcOnce(conn, WS_METHODS.serverGetConfig, {})) as Record<
            string,
            unknown
          >;
        };

        let config: Record<string, unknown>;
        try {
          config = await runConfigProbe(upstream);
        } catch (err) {
          // Never wake a sleeping thread sandbox back up just because its upstream closed mid-probe.
          if (
            existingSandboxId &&
            meta.cached_server_config_json &&
            refreshPayload?.reloadSecrets !== true
          ) {
            try {
              const parsed = JSON.parse(meta.cached_server_config_json) as Record<string, unknown>;
              const piProvider = await buildDurablePiServerProvider({});
              return mergeDurablePiProviderIntoServerConfig(parsed, piProvider);
            } catch {
              // fall through to probe sandbox retry
            }
          }
          const retrySandboxId = existingSandboxId
            ? vmIdForProviderProbe(ctx.orgId, ctx.userId)
            : probeSandboxId;
          this.upstreams.delete(retrySandboxId);
          if (retrySandboxId !== probeSandboxId) {
            await sandboxVmStub(this.env, retrySandboxId).prepareThreadSandbox({
              orgId: ctx.orgId,
              userId: ctx.userId,
              threadId: "config-probe",
              environmentId: meta.environment_id,
              projectId: null,
              projectTitle: null,
              repoFullName: null,
              defaultBranch: null,
              workspaceRoot: null,
              githubToken: null,
              baseSnapshotId: null,
              baseSnapshotImage: null,
              cachedSettingsJson: meta.cached_settings_json,
              cachedKeybindingsJson: meta.keybindings_json,
              prewarmedOnly: true,
              brokerOrigin: ctx.brokerOrigin,
              brokerToken,
            });
          }
          upstream = await this.getOrOpenUpstream(retrySandboxId, upstreamCtx);
          await upstream.ready;
          config = await runConfigProbe(upstream).catch(() => {
            throw err;
          });
        }
        const piProvider = await buildDurablePiServerProvider({});
        config = mergeDurablePiProviderIntoServerConfig(config, piProvider);
        this.ctx.storage.sql.exec(
          `UPDATE hub_meta SET cached_server_config_json = ?, cached_server_config_version = ?, updated_at = ? WHERE id = 'primary'`,
          JSON.stringify(config),
          configVersionKey,
          Date.now(),
        );
        this.broadcastConfigSnapshot(config);
        return config;
      })();

      if (!refreshProviders) {
        this.configBootstrapPromise = probe.finally(() => {
          if (this.configBootstrapPromise === probe) {
            this.configBootstrapPromise = null;
          }
        });
      }
      return probe;
    };

    const probePromise = startOrReuseProbe();

    // Prevent cold or unhealthy sandbox probes from stalling FirstRunGate (4s timeout).
    // Do not persist the fallback in SQLite so the real config replaces it once a VM boots.
    const fallbackTimeoutMs = refreshProviders ? 15_000 : 2_000;
    try {
      const winner = await Promise.race([
        probePromise.then((config) => ({ kind: "ok" as const, config })),
        new Promise<{ kind: "timeout" }>((resolve) =>
          setTimeout(() => resolve({ kind: "timeout" }), fallbackTimeoutMs),
        ),
      ]);
      if (winner.kind === "ok") {
        return winner.config;
      }
      // Keep the probe running in the background; attach catch so unhandled rejections never crash the DO.
      probePromise.catch((err) => {
        emitLog("warn", "dockyard.hub.config_probe_failed", {
          orgId: ctx.orgId,
          userId: ctx.userId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return await this.buildFallbackServerConfig(meta);
    } catch (err) {
      emitLog("warn", "dockyard.hub.config_probe_fallback", {
        orgId: ctx.orgId,
        userId: ctx.userId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (meta.cached_server_config_json) {
        try {
          const parsed = JSON.parse(meta.cached_server_config_json) as Record<string, unknown>;
          const piProvider = await buildDurablePiServerProvider({});
          return mergeDurablePiProviderIntoServerConfig(parsed, piProvider);
        } catch {
          // fall through to edge fallback
        }
      }
      return await this.buildFallbackServerConfig(meta);
    }
  }

  private callUpstreamRpcOnce(
    upstream: UpstreamConnection,
    tag: string,
    payload: unknown,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const upstreamId = this.nextUpstreamReqId++;
      const timer = setTimeout(() => {
        upstream.upstreamToClient.delete(upstreamId);
        reject(new Error(`Upstream RPC ${tag} timed out`));
      }, 45_000);

      const dummyClient = {
        ws: { readyState: 3 } as WebSocket,
        sessionId: "",
        orgId: "",
        userId: "",
        orgName: "",
        brokerOrigin: "",
        overrideEnvironmentId: null,
        displayName: "",
        githubLogin: "",
        avatarUrl: null,
        roles: [],
        permissions: [],
        foreignScope: null,
        frameParts: false,
        pendingPart: "",
        activeThreadId: null,
        activeProjectId: null,
        activeForeignUpstreamKey: null,
        shellSubReqIds: new Set<string | number>(),
        configSubReqIds: new Set<string | number>(),
        scheduledTaskSubReqIds: new Set<string | number>(),
        previewSubReqIds: new Set<string | number>(),
        authAccessSubReqIds: new Set<string | number>(),
        clientToUpstream: new Map(),
      } satisfies ClientConnection;

      upstream.upstreamToClient.set(upstreamId, {
        client: dummyClient,
        clientReqId: upstreamId,
        tag,
        threadId: null,
        onSuccess: (exitOrError: unknown) => {
          clearTimeout(timer);
          const exit = exitOrError as { _tag?: string; value?: unknown; cause?: unknown };
          if (exit?._tag === "Success") {
            resolve(exit.value);
          } else {
            reject(new Error(`Upstream RPC ${tag} failed: ${JSON.stringify(exit?.cause ?? exit)}`));
          }
        },
      });

      try {
        upstream.ws.send(
          JSON.stringify({
            _tag: "Request",
            id: upstreamId,
            tag,
            payload,
            headers: [],
          }),
        );
      } catch (err) {
        clearTimeout(timer);
        upstream.upstreamToClient.delete(upstreamId);
        upstream.closed = true;
        if (this.upstreams.get(upstream.sandboxId) === upstream) {
          this.upstreams.delete(upstream.sandboxId);
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Self-heals threads whose sandbox SQLite projection was lost (e.g. after a worker node went
   * offline before snapshot restore hardening) by re-syncing the project and re-creating the
   * thread shell inside the sandbox so subscribeThread, Diff, Terminal, and follow-up turns work.
   */
  private async repairMissingSandboxThread(
    sandboxId: string,
    threadId: string,
    client: ClientConnection,
  ): Promise<void> {
    if (this.repairingThreads.has(threadId)) return;
    this.repairingThreads.add(threadId);
    try {
      const row = this.getThreadRow(threadId);
      if (!row || row.deleted_at !== null || !row.shell_json) return;
      let shell: Record<string, unknown>;
      try {
        shell = JSON.parse(row.shell_json) as Record<string, unknown>;
      } catch {
        return;
      }
      const projectId = extractStringField(shell, "projectId") ?? row.project_id;
      if (!projectId) return;
      const project = await orgStub(this.env, client.orgId).getProject(projectId);
      const meta = this.readMeta();
      const brokerToken = await mintSandboxBrokerToken(this.env, {
        orgId: client.orgId,
        userId: client.userId,
        threadId,
        repoFullName: project?.repoFullName ?? null,
      });
      await threadComputeStub(this.env, sandboxId).prepareThreadSandbox({
        orgId: client.orgId,
        userId: client.userId,
        threadId,
        environmentId: meta.environment_id,
        projectId,
        projectTitle: project?.title ?? null,
        repoFullName: project?.repoFullName ?? null,
        defaultBranch: project?.defaultBranch ?? null,
        workspaceRoot: project?.workspaceRoot ?? null,
        githubToken: null,
        baseSnapshotId: null,
        baseSnapshotImage: null,
        cachedSettingsJson: meta.cached_settings_json,
        cachedKeybindingsJson: meta.keybindings_json,
        brokerOrigin: client.brokerOrigin,
        brokerToken,
      });

      const upstream = this.upstreams.get(sandboxId);
      if (!upstream || upstream.closed || upstream.ws.readyState !== 1) return;

      const rawSel =
        shell.modelSelection && typeof shell.modelSelection === "object"
          ? (shell.modelSelection as Record<string, unknown>)
          : null;
      const selInstanceId =
        extractStringField(rawSel, "instanceId") ??
        extractStringField(rawSel, "provider") ??
        extractStringField(rawSel, "providerInstanceId") ??
        "opencode";
      const selModel = extractStringField(rawSel, "model") ?? "beam-free";
      const modelSelection = {
        instanceId: selInstanceId,
        model: selModel,
        ...(rawSel?.options && typeof rawSel.options === "object"
          ? { options: rawSel.options }
          : {}),
      };
      await this.callUpstreamRpcOnce(upstream, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
        type: "thread.create",
        commandId: crypto.randomUUID(),
        threadId,
        projectId,
        title: extractStringField(shell, "title") ?? "Recovered thread",
        modelSelection,
        runtimeMode: extractStringField(shell, "runtimeMode") ?? "full-access",
        interactionMode: extractStringField(shell, "interactionMode") ?? "default",
        branch: extractStringField(shell, "branch"),
        worktreePath: extractStringField(shell, "worktreePath"),
        createdBy: "user",
        creationSource: "web",
      });

      this.recordActivity({
        level: "info",
        event: "dockyard.hub.thread.repaired",
        ok: true,
        orgId: client.orgId,
        userId: client.userId,
        sessionId: client.sessionId,
        threadId,
        projectId,
        sandboxId,
      });
    } catch (repairErr) {
      this.recordActivity({
        level: "error",
        event: "dockyard.hub.thread.repair_failed",
        ok: false,
        orgId: client.orgId,
        userId: client.userId,
        sessionId: client.sessionId,
        threadId,
        sandboxId,
        error: repairErr instanceof Error ? repairErr.message : String(repairErr),
      });
      throw repairErr;
    } finally {
      this.repairingThreads.delete(threadId);
    }
  }

  // ── Upstream Per-Thread WebSocket Pool ────────────────────────────────────

  private getOpenUpstream(sandboxId: string): UpstreamConnection | null {
    const existing = this.upstreams.get(sandboxId);
    if (existing && !existing.closed && existing.ws.readyState === 1) {
      return existing;
    }
    return null;
  }

  private async getOrOpenUpstream(
    sandboxId: string,
    ctx: {
      readonly orgId: string;
      readonly userId: string;
      readonly brokerOrigin: string;
      readonly brokerToken?: string;
      readonly threadId: string | null;
    },
  ): Promise<UpstreamConnection> {
    const existing = this.upstreams.get(sandboxId);
    if (existing && !existing.closed && existing.ws.readyState === 1) {
      return existing;
    }
    if (existing) {
      this.upstreams.delete(sandboxId);
    }
    const pendingOpen = this.upstreamOpenPromises.get(sandboxId);
    if (pendingOpen) {
      return pendingOpen;
    }
    const openWork = this.openUpstreamSocket(sandboxId, ctx).finally(() => {
      if (this.upstreamOpenPromises.get(sandboxId) === openWork) {
        this.upstreamOpenPromises.delete(sandboxId);
      }
    });
    this.upstreamOpenPromises.set(sandboxId, openWork);
    return openWork;
  }

  private async openUpstreamSocket(
    sandboxId: string,
    ctx: {
      readonly orgId: string;
      readonly userId: string;
      readonly brokerOrigin: string;
      readonly brokerToken?: string;
      readonly threadId: string | null;
    },
  ): Promise<UpstreamConnection> {
    const openStartedAt = performance.now();
    const envId = this.readMeta().environment_id;
    const brokerToken =
      ctx.brokerToken ??
      (await mintSandboxBrokerToken(this.env, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        threadId: ctx.threadId ?? "vm-daemon",
        repoFullName: null,
      }));
    const stub = threadComputeStub(this.env, sandboxId);
    const wsRes = await stub.fetch(
      new Request("https://sandbox.internal/ws?orchestrationProtocol=2&frameParts=1", {
        headers: {
          Upgrade: "websocket",
          "x-dockyard-org-id": ctx.orgId,
          "x-dockyard-user-id": ctx.userId,
          "x-dockyard-environment-id": envId,
          ...(ctx.threadId ? { "x-dockyard-thread-id": ctx.threadId } : {}),
          "x-dockyard-broker-origin": ctx.brokerOrigin,
          "x-dockyard-broker-token": brokerToken,
        },
      }),
    );
    const upstreamWs = wsRes.webSocket;
    if (!upstreamWs) {
      const errText = await wsRes.text().catch(() => "");
      const errMessage = `Failed to open upstream WS to sandbox ${sandboxId} (${wsRes.status}): ${errText.slice(0, 1500)}`;
      this.recordActivity({
        level: "error",
        event: "dockyard.hub.upstream.error",
        ok: false,
        orgId: ctx.orgId,
        userId: ctx.userId,
        threadId: ctx.threadId,
        sandboxId,
        durationMs: performance.now() - openStartedAt,
        error: errMessage,
        detail: { status: wsRes.status },
      });
      throw new Error(errMessage);
    }
    upstreamWs.accept();
    this.recordActivity({
      level: "info",
      event: "dockyard.hub.upstream.open",
      ok: true,
      orgId: ctx.orgId,
      userId: ctx.userId,
      threadId: ctx.threadId,
      sandboxId,
      durationMs: performance.now() - openStartedAt,
    });

    const conn: UpstreamConnection = {
      sandboxId,
      ws: upstreamWs,
      ready: Promise.resolve(),
      closed: false,
      pendingPart: "",
      previewSubUpstreamId: null,
      upstreamToClient: new Map(),
    };
    this.upstreams.set(sandboxId, conn);

    upstreamWs.addEventListener("message", (evt) => {
      if (typeof evt.data !== "string") return;
      let raw = evt.data;
      if (raw.startsWith(PART_PREFIX)) {
        const chunk = raw.slice(PART_PREFIX.length);
        if (conn.pendingPart.length + chunk.length > MAX_PENDING_PART_BYTES) {
          conn.pendingPart = "";
          conn.closed = true;
          try {
            upstreamWs.close(1009, "Frame too large");
          } catch {}
          return;
        }
        conn.pendingPart += chunk;
        upstreamWs.send('{"_tag":"Pong"}');
        return;
      }
      if (conn.pendingPart.length > 0) {
        if (conn.pendingPart.length + raw.length > MAX_PENDING_PART_BYTES) {
          conn.pendingPart = "";
          conn.closed = true;
          try {
            upstreamWs.close(1009, "Frame too large");
          } catch {}
          return;
        }
        raw = conn.pendingPart + raw;
        conn.pendingPart = "";
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      const tag = msg._tag;
      if (tag === "Pong" || tag === "Ping") {
        // Never touch sandbox idle heartbeat on keepalive frames; otherwise idle VMs never sleep.
        if (tag === "Ping") upstreamWs.send('{"_tag":"Pong"}');
        return;
      }
      const rawReqId = msg.requestId;
      const upstreamId = typeof rawReqId === "number" ? rawReqId : Number(rawReqId);
      if (conn.previewSubUpstreamId !== null && upstreamId === conn.previewSubUpstreamId) {
        if (tag === "Chunk" && Array.isArray(msg.values)) {
          try {
            upstreamWs.send(JSON.stringify({ _tag: "Ack", requestId: upstreamId }));
          } catch {}
          for (const c of this.clients) {
            if (c.ws.readyState !== 1) continue;
            for (const reqId of c.previewSubReqIds) {
              sendRpcChunk(c, reqId, msg.values);
            }
          }
        } else if (tag === "Exit") {
          conn.previewSubUpstreamId = null;
        }
        return;
      }
      const entry = conn.upstreamToClient.get(upstreamId);
      if (!entry) return;
      if (
        entry.tag !== WS_METHODS.subscribeVcsBranch &&
        entry.tag !== WS_METHODS.subscribeVcsStatus &&
        entry.tag !== WS_METHODS.subscribePreviewEvents
      ) {
        this.touchSandboxHeartbeat(sandboxId);
      }

      if (entry.onSuccess) {
        if (tag === "Exit") {
          conn.upstreamToClient.delete(upstreamId);
          entry.onSuccess(msg.exit);
        }
        return;
      }

      if (tag === "Chunk") {
        if (
          entry.tag === ORCHESTRATION_V2_WS_METHODS.subscribeThread &&
          Array.isArray(msg.values)
        ) {
          const tid = entry.threadId ?? "thread";
          for (const item of msg.values) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Record<string, unknown>;
            if (rec.kind === "snapshot") {
              const proj =
                rec.projection && typeof rec.projection === "object"
                  ? (rec.projection as Record<string, unknown>)
                  : rec.snapshot && typeof rec.snapshot === "object"
                    ? (rec.snapshot as Record<string, unknown>)
                    : null;
              if (proj) {
                this.aliasPromotedAttachmentsFromProjection(tid, proj);
              }
            } else if (rec.kind === "event" && rec.event && typeof rec.event === "object") {
              const ev = rec.event as Record<string, unknown>;
              if (ev.payload && typeof ev.payload === "object") {
                this.aliasPromotedAttachmentsFromProjection(tid, {
                  messages: [ev.payload],
                });
              }
            }
          }
        }
        sendJsonFrame(entry.client, { ...msg, requestId: entry.clientReqId });
      } else if (tag === "Exit") {
        conn.upstreamToClient.delete(upstreamId);
        entry.client.clientToUpstream.delete(entry.clientReqId);
        const exitObj = msg.exit as { _tag?: string; value?: unknown; cause?: unknown } | undefined;
        if (exitObj?._tag === "Success") {
          this.captureRpcExit(entry.client, entry.tag, sandboxId, entry.threadId, exitObj.value);
        } else if (exitObj?._tag === "Failure") {
          const failureText = truncateText(
            typeof exitObj.cause === "string"
              ? exitObj.cause
              : JSON.stringify(exitObj.cause ?? exitObj),
            1200,
          );
          this.recordActivity({
            level: "error",
            event: "dockyard.hub.upstream.rpc_failure",
            ok: false,
            orgId: entry.client.orgId,
            userId: entry.client.userId,
            sessionId: entry.client.sessionId,
            threadId: entry.threadId,
            sandboxId,
            rpcMethod: entry.tag,
            error: failureText,
          });
          if (
            entry.tag === ORCHESTRATION_V2_WS_METHODS.subscribeThread &&
            entry.threadId &&
            failureText.includes("ProjectionStoreThreadNotFoundError")
          ) {
            this.ctx.waitUntil(
              this.repairMissingSandboxThread(sandboxId, entry.threadId, entry.client).catch(
                (repairErr) => {
                  console.warn(
                    "[WorkspaceHubDO] repairMissingSandboxThread failed:",
                    repairErr instanceof Error ? repairErr.message : String(repairErr),
                  );
                },
              ),
            );
          }
        }
        sendJsonFrame(entry.client, { ...msg, requestId: entry.clientReqId });
      } else {
        sendJsonFrame(entry.client, { ...msg, requestId: entry.clientReqId });
      }
    });

    const onDisconnect = () => {
      if (conn.closed) return;
      conn.closed = true;
      if (this.upstreams.get(sandboxId) === conn) {
        this.upstreams.delete(sandboxId);
      }
      const abortedCount = conn.upstreamToClient.size;
      if (abortedCount > 0) {
        this.recordActivity({
          level: "warn",
          event: "dockyard.hub.upstream.close",
          ok: false,
          orgId: ctx.orgId,
          userId: ctx.userId,
          threadId: ctx.threadId,
          sandboxId,
          error: `Upstream sandbox WS closed with ${abortedCount} in-flight request(s)`,
          detail: { abortedCount },
        });
      }
      for (const [upstreamId, entry] of conn.upstreamToClient) {
        if (entry.onSuccess) {
          entry.onSuccess({ _tag: "Failure", cause: [{ _tag: "Die", defect: "Upstream closed" }] });
        } else {
          entry.client.clientToUpstream.delete(entry.clientReqId);
          sendRpcFailure(entry.client, entry.clientReqId, "Sandbox connection closed");
        }
        conn.upstreamToClient.delete(upstreamId);
      }
    };
    upstreamWs.addEventListener("close", onDisconnect);
    upstreamWs.addEventListener("error", onDisconnect);

    for (const c of this.clients) {
      if (c.previewSubReqIds.size > 0) {
        this.ensureUpstreamPreviewSubscription(conn);
        break;
      }
    }

    this.ctx.waitUntil(this.replayPendingOrgOpsForSandbox(sandboxId, conn).catch(() => {}));

    return conn;
  }

  private closeUpstreamConnection(
    key: string,
    conn: UpstreamConnection,
    code: number,
    reason: string,
  ): void {
    if (conn.closed) {
      if (this.upstreams.get(key) === conn) {
        this.upstreams.delete(key);
      }
      return;
    }
    const failureMsg =
      reason || (conn.isForeign ? "Shared thread connection closed" : "Sandbox connection closed");
    for (const [upstreamId, entry] of conn.upstreamToClient) {
      if (entry.onSuccess) {
        entry.onSuccess({
          _tag: "Failure",
          cause: [{ _tag: "Die", defect: failureMsg }],
        });
      } else {
        entry.client.clientToUpstream.delete(entry.clientReqId);
        sendRpcFailure(entry.client, entry.clientReqId, failureMsg);
      }
      conn.upstreamToClient.delete(upstreamId);
    }
    conn.closed = true;
    if (this.upstreams.get(key) === conn) {
      this.upstreams.delete(key);
    }
    try {
      conn.ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  private async getOrOpenForeignUpstream(input: {
    readonly orgId: string;
    readonly ownerUserId: string;
    readonly principalUserId: string;
    readonly threadId: string;
    readonly brokerOrigin: string;
  }): Promise<{ readonly key: string; readonly conn: UpstreamConnection }> {
    const key = `foreign:${input.ownerUserId}:${input.threadId}`;
    const existing = this.upstreams.get(key);
    if (existing && !existing.closed && existing.ws.readyState === 1) {
      return { key, conn: existing };
    }
    if (existing) {
      this.upstreams.delete(key);
    }
    const pendingOpen = this.upstreamOpenPromises.get(key);
    if (pendingOpen) {
      return { key, conn: await pendingOpen };
    }
    const openWork = this.openForeignUpstreamSocket(key, input).finally(() => {
      if (this.upstreamOpenPromises.get(key) === openWork) {
        this.upstreamOpenPromises.delete(key);
      }
    });
    this.upstreamOpenPromises.set(key, openWork);
    return { key, conn: await openWork };
  }

  private async openForeignUpstreamSocket(
    upstreamKey: string,
    input: {
      readonly orgId: string;
      readonly ownerUserId: string;
      readonly principalUserId: string;
      readonly threadId: string;
      readonly brokerOrigin: string;
    },
  ): Promise<UpstreamConnection> {
    const authToken = await signForeignAttachToken(this.env.SESSION_SECRET, {
      orgId: input.orgId,
      ownerUserId: input.ownerUserId,
      principalUserId: input.principalUserId,
      threadId: input.threadId,
    });
    const ownerHub = workspaceHubStub(this.env, hubIdForUserOrg(input.orgId, input.ownerUserId));
    const wsRes = await ownerHub.fetch(
      new Request("https://dockyard.internal/_internal/foreign-ws?frameParts=1", {
        headers: {
          Upgrade: "websocket",
          "x-dockyard-org-id": input.orgId,
          "x-dockyard-owner-user-id": input.ownerUserId,
          "x-dockyard-foreign-principal-user-id": input.principalUserId,
          "x-dockyard-foreign-thread-id": input.threadId,
          "x-dockyard-broker-origin": input.brokerOrigin,
          "x-dockyard-internal-auth": authToken,
        },
      }),
    );
    const upstreamWs = wsRes.webSocket;
    if (!upstreamWs) {
      const errText = await wsRes.text().catch(() => "");
      throw new Error(
        `Failed to attach to shared thread ${input.threadId} (${wsRes.status}): ${errText.slice(0, 400)}`,
      );
    }
    upstreamWs.accept();
    const conn: UpstreamConnection = {
      sandboxId: upstreamKey,
      ws: upstreamWs,
      isForeign: true,
      foreignThreadId: input.threadId,
      ready: Promise.resolve(),
      closed: false,
      pendingPart: "",
      previewSubUpstreamId: null,
      upstreamToClient: new Map(),
    };
    this.upstreams.set(upstreamKey, conn);

    upstreamWs.addEventListener("message", (evt) => {
      if (typeof evt.data !== "string") return;
      let raw = evt.data;
      if (raw.startsWith(PART_PREFIX)) {
        const chunk = raw.slice(PART_PREFIX.length);
        if (conn.pendingPart.length + chunk.length > MAX_PENDING_PART_BYTES) {
          conn.pendingPart = "";
          this.closeUpstreamConnection(upstreamKey, conn, 1009, "Frame too large");
          return;
        }
        conn.pendingPart += chunk;
        upstreamWs.send('{"_tag":"Pong"}');
        return;
      }
      if (conn.pendingPart.length > 0) {
        if (conn.pendingPart.length + raw.length > MAX_PENDING_PART_BYTES) {
          conn.pendingPart = "";
          this.closeUpstreamConnection(upstreamKey, conn, 1009, "Frame too large");
          return;
        }
        raw = conn.pendingPart + raw;
        conn.pendingPart = "";
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      const tag = msg._tag;
      if (tag === "Pong" || tag === "Ping") {
        if (tag === "Ping") upstreamWs.send('{"_tag":"Pong"}');
        return;
      }
      const rawReqId = msg.requestId;
      const upstreamId = typeof rawReqId === "number" ? rawReqId : Number(rawReqId);
      const entry = conn.upstreamToClient.get(upstreamId);
      if (!entry) return;
      if (entry.onSuccess) {
        if (tag === "Exit") {
          conn.upstreamToClient.delete(upstreamId);
          entry.onSuccess(msg.exit);
        }
        return;
      }
      if (tag === "Exit") {
        conn.upstreamToClient.delete(upstreamId);
        entry.client.clientToUpstream.delete(entry.clientReqId);
      }
      sendJsonFrame(entry.client, { ...msg, requestId: entry.clientReqId });
    });

    const onDisconnect = () => {
      this.closeUpstreamConnection(upstreamKey, conn, 1000, "Shared thread connection closed");
    };
    upstreamWs.addEventListener("close", onDisconnect);
    upstreamWs.addEventListener("error", onDisconnect);

    return conn;
  }

  private ensureUpstreamPreviewSubscription(conn: UpstreamConnection): void {
    if (
      conn.isForeign ||
      conn.closed ||
      conn.ws.readyState !== 1 ||
      conn.previewSubUpstreamId !== null
    )
      return;
    const upstreamId = this.nextUpstreamReqId++;
    conn.previewSubUpstreamId = upstreamId;
    try {
      conn.ws.send(
        JSON.stringify({
          _tag: "Request",
          id: upstreamId,
          tag: WS_METHODS.subscribePreviewEvents,
          payload: {},
          headers: [],
        }),
      );
    } catch {
      conn.previewSubUpstreamId = null;
    }
  }

  private pruneUnusedUpstreams(): void {
    const activeSandboxes = new Set<string>();
    for (const c of this.clients) {
      if (c.ws.readyState !== 1) continue;
      if (c.activeForeignUpstreamKey) {
        activeSandboxes.add(c.activeForeignUpstreamKey);
      }
      if (!c.activeThreadId) continue;
      const row = this.getThreadRow(c.activeThreadId);
      if (row) activeSandboxes.add(row.sandbox_id);
    }
    for (const [sandboxId, conn] of this.upstreams) {
      if (conn.closed) {
        this.upstreams.delete(sandboxId);
        continue;
      }
      if (conn.upstreamToClient.size > 0 || activeSandboxes.has(sandboxId)) {
        continue;
      }
      this.closeUpstreamConnection(sandboxId, conn, 1000, "idle");
    }
  }

  private releaseUnusedUpstreamPreviewSubscriptions(): void {
    for (const c of this.clients) {
      if (c.previewSubReqIds.size > 0) return;
    }
    for (const conn of this.upstreams.values()) {
      if (conn.previewSubUpstreamId === null) continue;
      const upstreamId = conn.previewSubUpstreamId;
      conn.previewSubUpstreamId = null;
      if (!conn.closed && conn.ws.readyState === 1) {
        try {
          conn.ws.send(JSON.stringify({ _tag: "Interrupt", requestId: upstreamId }));
        } catch {
          // ignore
        }
      }
    }
  }

  private async resolveTargetThreadForRpc(
    client: ClientConnection,
    frame: RpcRequestFrame,
  ): Promise<{
    readonly threadId: string;
    readonly projectId: string | null;
    readonly isThreadCreate: boolean;
    readonly forkSourceThreadId: string | null;
    readonly coLocateSandboxId?: string | null;
    readonly parentThreadId?: string | null;
    readonly existingRow?: ThreadRegistryRow | null;
  } | null> {
    const payload =
      frame.payload && typeof frame.payload === "object"
        ? (frame.payload as Record<string, unknown>)
        : {};

    // 1. Direct threadId on payload
    const directThreadId = extractStringField(payload, "threadId");
    const lineageObj =
      payload.lineage && typeof payload.lineage === "object"
        ? (payload.lineage as Record<string, unknown>)
        : null;
    const isSideChat = payload.sideChat === true || lineageObj?.sideChat === true;
    const resolveParentCoLocation = (parentId: string | null) => {
      if (!isSideChat || !parentId) return null;
      return this.getThreadRow(parentId)?.sandbox_id ?? null;
    };

    if (frame.tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
      const cmdType = extractStringField(payload, "type") ?? "";
      const projectId = extractStringField(payload, "projectId");
      if (cmdType === "thread.create" && directThreadId) {
        const parentId =
          extractStringField(payload, "parentThreadId") ??
          extractStringField(lineageObj, "parentThreadId");
        return {
          threadId: directThreadId,
          projectId,
          isThreadCreate: true,
          forkSourceThreadId: null,
          coLocateSandboxId: resolveParentCoLocation(parentId),
          parentThreadId: parentId,
        };
      }
      if (cmdType === "thread.fork") {
        const targetThreadId = extractStringField(payload, "targetThreadId") ?? directThreadId;
        const sourceThreadId =
          extractStringField(payload, "sourceThreadId") ??
          extractStringField(payload, "parentThreadId");
        if (targetThreadId) {
          const sourceRow = sourceThreadId ? this.getThreadRow(sourceThreadId) : null;
          const coLocate = resolveParentCoLocation(sourceThreadId);
          return {
            threadId: targetThreadId,
            projectId: projectId ?? sourceRow?.project_id ?? null,
            isThreadCreate: true,
            forkSourceThreadId: coLocate ? null : sourceThreadId,
            coLocateSandboxId: coLocate,
            parentThreadId: sourceThreadId,
          };
        }
      }
      if (cmdType === "thread.merge_back") {
        const targetThreadId =
          extractStringField(payload, "targetThreadId") ??
          extractStringField(payload, "sourceThreadId") ??
          directThreadId;
        if (targetThreadId) {
          const existing = this.getThreadRow(targetThreadId);
          return {
            threadId: targetThreadId,
            projectId: projectId ?? existing?.project_id ?? null,
            isThreadCreate: false,
            forkSourceThreadId: null,
          };
        }
      }
      if (directThreadId) {
        const existing = this.getThreadRow(directThreadId);
        return {
          threadId: directThreadId,
          projectId: projectId ?? existing?.project_id ?? null,
          isThreadCreate: false,
          forkSourceThreadId: null,
          existingRow: existing,
        };
      }
      const parentThreadId = extractStringField(payload, "parentThreadId");
      if (parentThreadId) {
        const existing = this.getThreadRow(parentThreadId);
        return {
          threadId: parentThreadId,
          projectId: projectId ?? existing?.project_id ?? null,
          isThreadCreate: false,
          forkSourceThreadId: null,
        };
      }
      return null;
    }

    if (frame.tag === ORCHESTRATION_V2_WS_METHODS.launchThread) {
      const projectId = extractStringField(payload, "projectId");
      let threadId = directThreadId;
      if (!threadId && client.activeThreadId) {
        const activeRow = this.getThreadRow(client.activeThreadId);
        if (
          activeRow &&
          activeRow.prewarmed_only === 1 &&
          activeRow.deleted_at === null &&
          (!projectId || activeRow.project_id === projectId)
        ) {
          threadId = activeRow.thread_id;
        }
      }
      return {
        threadId: threadId ?? crypto.randomUUID(),
        projectId,
        isThreadCreate: true,
        forkSourceThreadId: null,
      };
    }

    if (directThreadId) {
      const existing = this.getThreadRow(directThreadId);
      if (
        frame.tag === ORCHESTRATION_V2_WS_METHODS.subscribeThread &&
        existing &&
        existing.deleted_at === null &&
        !isMiniOrbThreadId(directThreadId)
      ) {
        client.activeThreadId = directThreadId;
      }
      return {
        threadId: directThreadId,
        projectId: existing?.project_id ?? extractStringField(payload, "projectId"),
        isThreadCreate: false,
        forkSourceThreadId: null,
        existingRow: existing,
      };
    }

    // 1b. Deterministic per-thread workspace symlink (`/workspace/threads/<threadId>`)
    // Makes Files view, Diff/Review view, Git/VCS, and Terminals self-routing across multiple tabs.
    const cwd = extractStringField(payload, "cwd") ?? extractStringField(payload, "workspaceRoot");
    const cwdThreadId = extractThreadIdFromWorkspacePath(cwd);
    if (cwdThreadId) {
      const existing = this.getThreadRow(cwdThreadId);
      return {
        threadId: cwdThreadId,
        projectId: existing?.project_id ?? extractStringField(payload, "projectId"),
        isThreadCreate: false,
        forkSourceThreadId: null,
        existingRow: existing,
      };
    }

    // 2. Workspace-scoped RPCs (`cwd` / `projectId`) route to the client's active thread (or draft!)
    if (client.activeThreadId) {
      const existing = this.getThreadRow(client.activeThreadId);
      if (!existing || existing.deleted_at !== null) {
        if (this.foreignThreadOwnerByThreadId.has(client.activeThreadId)) {
          return {
            threadId: client.activeThreadId,
            projectId: null,
            isThreadCreate: false,
            forkSourceThreadId: null,
            existingRow: null,
          };
        }
        client.activeThreadId = null;
        client.activeForeignUpstreamKey = null;
      } else {
        return {
          threadId: client.activeThreadId,
          projectId: existing.project_id ?? client.activeProjectId,
          isThreadCreate: false,
          forkSourceThreadId: null,
          existingRow: existing,
        };
      }
    }

    // 3. Fallback: match by cwd or projectId -> most recent thread in that project
    const payloadProjectId = extractStringField(payload, "projectId");
    const resolvedProject = cwd
      ? await orgStub(this.env, client.orgId).getProjectByWorkspaceRoot(cwd)
      : payloadProjectId
        ? await orgStub(this.env, client.orgId).getProject(payloadProjectId)
        : null;
    if (resolvedProject) {
      const recent = this.ctx.storage.sql
        .exec<ThreadRegistryRow>(
          `SELECT * FROM thread_registry
           WHERE project_id = ? AND deleted_at IS NULL AND thread_id != ?
           ORDER BY prewarmed_only ASC, updated_at DESC LIMIT 1`,
          resolvedProject.id,
          MINI_ORB_THREAD_ID,
        )
        .toArray()[0];
      if (recent) {
        return {
          threadId: recent.thread_id,
          projectId: resolvedProject.id,
          isThreadCreate: false,
          forkSourceThreadId: null,
        };
      }
      return {
        threadId: `org-util-${resolvedProject.id}`,
        projectId: resolvedProject.id,
        isThreadCreate: false,
        forkSourceThreadId: null,
      };
    }

    // 4. Org-level utility RPCs with no active thread (Diagnostics, PR detail, etc.)
    const policy = getRpcRoutePolicy(frame.tag);
    if (policy === "thread_or_hub") {
      const recentAny = this.ctx.storage.sql
        .exec<ThreadRegistryRow>(
          `SELECT * FROM thread_registry
           WHERE deleted_at IS NULL
           ORDER BY prewarmed_only ASC, updated_at DESC LIMIT 1`,
        )
        .toArray()[0];
      if (recentAny) {
        return {
          threadId: recentAny.thread_id,
          projectId: recentAny.project_id,
          isThreadCreate: false,
          forkSourceThreadId: null,
        };
      }
      const firstProject = (await orgStub(this.env, client.orgId).listProjects(false))[0] ?? null;
      return {
        threadId: firstProject ? `org-util-${firstProject.id}` : `org-util-${client.orgId}`,
        projectId: firstProject?.id ?? null,
        isThreadCreate: false,
        forkSourceThreadId: null,
      };
    }

    return null;
  }

  private async handleForeignScopedRpcRequest(
    client: ClientConnection,
    scope: ForeignClientScope,
    frame: RpcRequestFrame,
  ): Promise<void> {
    const { id, tag, payload } = frame;
    if (tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
      // Authoritatively re-verify access on every mutating command so a dropped push cannot leave a revoked collaborator driving.
      const liveAccess = await orgStub(this.env, client.orgId)
        .getThreadAccess(scope.threadId, scope.principalUserId)
        .catch(() => null);
      if (!liveAccess || liveAccess.ownerUserId !== client.userId || liveAccess.role === "none") {
        sendRpcFailure(client, id, "Access to this shared thread has been revoked.");
        try {
          client.ws.close(4003, "Shared thread access revoked");
        } catch {
          // ignore
        }
        return;
      }
      if (liveAccess.role === "view" || liveAccess.role === "collaborate") {
        scope.role = liveAccess.role;
      }
    }
    const auth = authorizeForeignRpcRequest(scope, tag, payload);
    if (!auth.ok) {
      sendRpcFailure(client, id, auth.reason);
      return;
    }

    const row = this.getThreadRow(scope.threadId);
    if (!row || row.deleted_at !== null) {
      sendRpcFailure(client, id, `Shared thread '${scope.threadId}' is no longer available.`);
      return;
    }

    const sandboxId = row.sandbox_id;
    const inflight = this.readyPromises.get(sandboxId);
    if (inflight) {
      await inflight;
    }

    let effectivePayload = payload;
    if (tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
      effectivePayload = prepareMultiplayerDispatchCommand({
        payload,
        foreignScope: scope,
        ownerAuthor: null,
        isSharedThread: true,
      });
      if (this.forkSnapshotValid.delete(sandboxId)) {
        this.ctx.waitUntil(
          threadComputeStub(this.env, sandboxId)
            .invalidateForkSnapshot()
            .catch(() => {}),
        );
      }
    }

    const upstreamCtx = {
      orgId: client.orgId,
      userId: client.userId,
      brokerOrigin: client.brokerOrigin,
      threadId: scope.threadId,
    };
    let upstream = this.getOpenUpstream(sandboxId);
    if (!upstream) {
      upstream = await this.getOrOpenUpstream(sandboxId, upstreamCtx);
      await upstream.ready;
    }

    const sendToUpstream = (conn: UpstreamConnection) => {
      const upstreamId = this.nextUpstreamReqId++;
      conn.upstreamToClient.set(upstreamId, {
        client,
        clientReqId: id,
        tag,
        threadId: scope.threadId,
      });
      client.clientToUpstream.set(id, { sandboxId, upstreamId, conn });
      this.touchSandboxHeartbeat(sandboxId);
      sendUpstreamJsonFrame(conn.ws, {
        ...frame,
        payload: effectivePayload,
        id: upstreamId,
      });
    };

    try {
      sendToUpstream(upstream);
    } catch {
      this.upstreams.delete(sandboxId);
      upstream = await this.getOrOpenUpstream(sandboxId, upstreamCtx);
      await upstream.ready;
      sendToUpstream(upstream);
    }
  }

  private async handleClientRpcRequest(
    client: ClientConnection,
    frame: RpcRequestFrame,
  ): Promise<void> {
    if (client.foreignScope) {
      await this.handleForeignScopedRpcRequest(client, client.foreignScope, frame);
      return;
    }

    const { id, tag, payload } = frame;

    if (
      tag === ORCHESTRATION_V2_WS_METHODS.subscribeThread &&
      payload &&
      typeof payload === "object"
    ) {
      const subThreadId = extractStringField(payload as Record<string, unknown>, "threadId");
      if (subThreadId && client.activeThreadId !== subThreadId) {
        client.activeThreadId = subThreadId;
        if (this.getThreadRow(subThreadId)) {
          client.activeForeignUpstreamKey = null;
        }
        this.pruneUnusedUpstreams();
      }
    }

    // ── Control-plane RPCs (0 containers woken!) ────────────────────────────
    if (tag === WS_METHODS.serverProbe) {
      sendRpcSuccess(client, id, { serverTime: new Date().toISOString() });
      return;
    }

    if (tag === ORCHESTRATION_V2_WS_METHODS.subscribeShell) {
      const snapshot = await this.buildShellSnapshot(client.orgId, client.userId);
      client.shellSubReqIds.add(id);
      sendRpcChunk(client, id, [{ kind: "snapshot", snapshot }, { kind: "synchronized" }]);
      return;
    }

    if (tag === WS_METHODS.subscribeServerLifecycle) {
      const environment = this.buildEnvironmentDescriptor(
        client.orgName,
        client.overrideEnvironmentId,
      );
      sendRpcChunk(client, id, [
        {
          version: 1,
          sequence: 1,
          type: "welcome",
          payload: {
            environment,
            cwd: "/workspace",
            projectName: "workspace",
            bootstrapStatus: "complete",
          },
        },
        {
          version: 1,
          sequence: 2,
          type: "ready",
          payload: {
            at: new Date().toISOString(),
            environment,
          },
        },
      ]);
      return;
    }

    if (tag === WS_METHODS.subscribeAuthAccess) {
      client.authAccessSubReqIds.add(id);
      const snapshot = await this.buildAuthAccessSnapshotForClient(client);
      sendRpcChunk(client, id, [
        { version: 1, revision: this.authAccessRev, type: "snapshot", payload: snapshot },
      ]);
      return;
    }

    if (tag === WS_METHODS.serverGetConfig) {
      const config = await this.fetchAndCacheServerConfig(client, false);
      sendRpcSuccess(client, id, this.customizeServerConfigForClient(config, client));
      return;
    }

    if (tag === WS_METHODS.subscribeServerConfig) {
      const config = await this.fetchAndCacheServerConfig(client, false);
      client.configSubReqIds.add(id);
      sendRpcChunk(client, id, [
        {
          version: 1,
          type: "snapshot",
          config: this.customizeServerConfigForClient(config, client),
        },
      ]);
      return;
    }

    if (tag === WS_METHODS.serverRefreshProviders) {
      const refreshObj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
      const requestedInstanceId = extractStringField(refreshObj, "instanceId");
      const requestedCwd = extractStringField(refreshObj, "cwd");
      const isBackgroundProbe = Boolean(
        requestedInstanceId ||
        requestedCwd ||
        refreshObj?.modelCatalogOnly === true ||
        refreshObj?.limitsOnly === true,
      );
      const hasOpenUpstream = [...this.upstreams.values()].some(
        (u) => !u.isForeign && !u.closed && u.ws.readyState === 1,
      );
      const meta = this.readMeta();
      // Never spin up a cold config-probe VM on draft page load or picker open for background probes.
      if (
        isBackgroundProbe &&
        !hasOpenUpstream &&
        refreshObj?.reloadSecrets !== true &&
        meta.cached_server_config_json
      ) {
        try {
          const cached = JSON.parse(meta.cached_server_config_json) as Record<string, unknown>;
          const piProvider = await buildDurablePiServerProvider({});
          const merged = mergeDurablePiProviderIntoServerConfig(cached, piProvider);
          sendRpcSuccess(client, id, { providers: merged.providers ?? [] });
          return;
        } catch {
          // fall through to live probe
        }
      }
      const config = await this.fetchAndCacheServerConfig(client, true, refreshObj);
      this.broadcastConfigSnapshot(config);
      sendRpcSuccess(client, id, { providers: config.providers ?? [] });
      return;
    }

    if (tag === WS_METHODS.serverGetSettings) {
      const meta = this.readMeta();
      if (meta.cached_settings_json) {
        try {
          sendRpcSuccess(
            client,
            id,
            ensureDurablePiEnabledInSettingsRecord(JSON.parse(meta.cached_settings_json)),
          );
          return;
        } catch {
          // fall through
        }
      }
      const config = await this.fetchAndCacheServerConfig(client, false);
      sendRpcSuccess(client, id, config.settings ?? {});
      return;
    }

    // Authoritative control-plane settings update (0 containers woken; asynchronously synced to live sandboxes)
    if (tag === WS_METHODS.serverUpdateSettings) {
      const envelope =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const hasEnvelope = "patch" in envelope || "providerInstanceMutation" in envelope;
      const patch = (
        hasEnvelope
          ? envelope.patch && typeof envelope.patch === "object"
            ? envelope.patch
            : {}
          : envelope
      ) as ServerSettingsPatch;
      const providerMutation =
        hasEnvelope &&
        envelope.providerInstanceMutation &&
        typeof envelope.providerInstanceMutation === "object"
          ? (envelope.providerInstanceMutation as ProviderInstanceMutation)
          : null;
      const meta = this.readMeta();
      let currentRaw: Record<string, unknown> = {};
      if (meta.cached_settings_json) {
        try {
          currentRaw = JSON.parse(meta.cached_settings_json) as Record<string, unknown>;
        } catch {
          currentRaw = {};
        }
      } else if (meta.cached_server_config_json) {
        try {
          const cached = JSON.parse(meta.cached_server_config_json) as Record<string, unknown>;
          if (cached.settings && typeof cached.settings === "object") {
            currentRaw = cached.settings as Record<string, unknown>;
          }
        } catch {
          currentRaw = {};
        }
      }
      const baseSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        ...ensureDurablePiEnabledInSettingsRecord(currentRaw),
      } as ServerSettings;
      let updatedSettings = applyServerSettingsPatch(baseSettings, patch);
      if (providerMutation) {
        updatedSettings = applyHubProviderInstanceMutation(updatedSettings, providerMutation);
      }
      let nextCachedConfigJson = meta.cached_server_config_json;
      if (meta.cached_server_config_json) {
        try {
          const cached = JSON.parse(meta.cached_server_config_json) as Record<string, unknown>;
          cached.settings = updatedSettings;
          nextCachedConfigJson = JSON.stringify(cached);
        } catch {
          // keep existing
        }
      }
      this.ctx.storage.sql.exec(
        `UPDATE hub_meta SET cached_server_config_json = ?, cached_settings_json = ?, updated_at = ? WHERE id = 'primary'`,
        nextCachedConfigJson,
        JSON.stringify(updatedSettings),
        Date.now(),
      );
      for (const c of this.clients) {
        for (const reqId of c.configSubReqIds) {
          sendRpcChunk(c, reqId, [
            { version: 1, type: "settingsUpdated", payload: { settings: updatedSettings } },
          ]);
        }
      }
      // Best-effort propagate full original envelope to already-open sandboxes without waking sleeping ones.
      for (const [, conn] of this.upstreams) {
        if (!conn.isForeign && !conn.closed && conn.ws.readyState === 1) {
          this.ctx.waitUntil(
            this.callUpstreamRpcOnce(conn, WS_METHODS.serverUpdateSettings, payload).catch(
              () => {},
            ),
          );
        }
      }
      sendRpcSuccess(client, id, updatedSettings);
      return;
    }

    if (tag === WS_METHODS.serverUpsertKeybinding || tag === WS_METHODS.serverRemoveKeybinding) {
      const meta = this.readMeta();
      let rawRules: Array<KeybindingRule> = [];
      if (meta.keybindings_json) {
        try {
          const parsed = JSON.parse(meta.keybindings_json);
          if (Array.isArray(parsed)) rawRules = parsed as Array<KeybindingRule>;
        } catch {
          rawRules = [];
        }
      }
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const command = extractStringField(obj, "command");
      const key = extractStringField(obj, "key");
      const when = extractStringField(obj, "when") ?? undefined;
      const replaceObj =
        obj.replace && typeof obj.replace === "object"
          ? (obj.replace as Record<string, unknown>)
          : null;
      if (tag === WS_METHODS.serverUpsertKeybinding && command && key) {
        const rule: KeybindingRule =
          when === undefined
            ? { key, command: command as KeybindingRule["command"] }
            : { key, command: command as KeybindingRule["command"], when };
        const replaceCmd = extractStringField(replaceObj, "command");
        const replaceKey = extractStringField(replaceObj, "key");
        const replaceWhen = extractStringField(replaceObj, "when") ?? undefined;
        const replaceTarget: KeybindingRule | null =
          replaceCmd && replaceKey
            ? replaceWhen === undefined
              ? { key: replaceKey, command: replaceCmd as KeybindingRule["command"] }
              : {
                  key: replaceKey,
                  command: replaceCmd as KeybindingRule["command"],
                  when: replaceWhen,
                }
            : null;
        let siblingDefaults: ReadonlyArray<KeybindingRule> = [];
        if (
          (!replaceTarget ||
            (replaceTarget.command === rule.command &&
              DEFAULT_KEYBINDINGS.some((entry) => isSameKeybindingRule(entry, replaceTarget)))) &&
          !rawRules.some((entry) => entry.command === rule.command) &&
          compileResolvedKeybindingRule(rule) !== null
        ) {
          const visibleBindings = mergeWithDefaultKeybindings(
            compileResolvedKeybindingsConfig(rawRules),
          ).filter((entry) => entry.command === rule.command);
          siblingDefaults = DEFAULT_KEYBINDINGS.filter((entry) => {
            if (
              entry.command !== rule.command ||
              (replaceTarget && isSameKeybindingRule(entry, replaceTarget)) ||
              isSameKeybindingRule(entry, rule)
            ) {
              return false;
            }
            const resolved = compileResolvedKeybindingRule(entry);
            return (
              resolved !== null &&
              visibleBindings.some((binding) => isSameResolvedKeybindingRule(binding, resolved))
            );
          });
        }
        const retained = rawRules.filter(
          (entry) =>
            (!replaceTarget || !isSameKeybindingRule(entry, replaceTarget)) &&
            !isSameKeybindingRule(entry, rule),
        );
        const availableSlots = MAX_KEYBINDINGS_COUNT - 1;
        rawRules =
          siblingDefaults.length > 0 && retained.length + siblingDefaults.length <= availableSlots
            ? [...retained, ...siblingDefaults, rule]
            : [...retained.slice(-availableSlots), rule];
      } else if (tag === WS_METHODS.serverRemoveKeybinding && command && key) {
        const target: KeybindingRule =
          when === undefined
            ? { key, command: command as KeybindingRule["command"] }
            : { key, command: command as KeybindingRule["command"], when };
        rawRules = rawRules.filter((entry) => !isSameKeybindingRule(entry, target));
      }
      const resolvedBindings = mergeWithDefaultKeybindings(
        compileResolvedKeybindingsConfig(rawRules),
      );
      let nextCachedConfigJson = meta.cached_server_config_json;
      if (meta.cached_server_config_json) {
        try {
          const cached = JSON.parse(meta.cached_server_config_json) as Record<string, unknown>;
          cached.keybindings = resolvedBindings;
          nextCachedConfigJson = JSON.stringify(cached);
        } catch {
          // ignore
        }
      }
      this.ctx.storage.sql.exec(
        `UPDATE hub_meta SET keybindings_json = ?, cached_server_config_json = ?, updated_at = ? WHERE id = 'primary'`,
        JSON.stringify(rawRules),
        nextCachedConfigJson,
        Date.now(),
      );
      for (const c of this.clients) {
        for (const reqId of c.configSubReqIds) {
          sendRpcChunk(c, reqId, [
            {
              version: 1,
              type: "keybindingsUpdated",
              payload: { keybindings: resolvedBindings, issues: [] },
            },
          ]);
        }
      }
      sendRpcSuccess(client, id, { keybindings: resolvedBindings, issues: [] });
      return;
    }

    if (tag === WS_METHODS.serverGetUsageSummary) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const today = new Date().toISOString().slice(0, 10);
      const sinceDay = extractStringField(obj, "sinceDay") ?? "2020-01-01";
      const untilDay = extractStringField(obj, "untilDay") ?? today;
      const timeZone = extractStringField(obj, "timeZone") ?? "UTC";
      const resolution = obj.resolution === "hour" ? "hour" : "day";
      const sinceTime = extractStringField(obj, "sinceTime");
      const untilTime = extractStringField(obj, "untilTime");
      const modelFilter =
        obj.modelFilter && typeof obj.modelFilter === "object"
          ? (obj.modelFilter as {
              readonly include?: ReadonlyArray<{
                readonly provider?: string;
                readonly model?: string;
              }>;
              readonly exclude?: ReadonlyArray<{
                readonly provider?: string;
                readonly model?: string;
              }>;
            })
          : null;
      const openEntries = [...this.upstreams.entries()].filter(
        ([, c]) => !c.isForeign && !c.closed && c.ws.readyState === 1,
      );
      const liveOverrides = new Map<
        string,
        {
          readonly buckets: ReadonlyArray<Record<string, unknown>>;
          readonly sources: ReadonlyArray<Record<string, unknown>>;
        }
      >();
      if (openEntries.length > 0) {
        if (resolution === "hour" || sinceTime || untilTime) {
          await Promise.all(
            openEntries.map(async ([sid, c]) => {
              const live = (await this.callUpstreamRpcOnce(c, WS_METHODS.serverGetUsageSummary, {
                sinceDay,
                untilDay,
                timeZone,
                resolution,
                ...(sinceTime ? { sinceTime } : {}),
                ...(untilTime ? { untilTime } : {}),
                ...(modelFilter ? { modelFilter } : {}),
              }).catch(() => null)) as {
                buckets?: ReadonlyArray<Record<string, unknown>>;
                sources?: ReadonlyArray<Record<string, unknown>>;
              } | null;
              if (live) {
                liveOverrides.set(sid, {
                  buckets: Array.isArray(live.buckets) ? live.buckets : [],
                  sources: Array.isArray(live.sources) ? live.sources : [],
                });
              }
            }),
          );
        } else {
          await Promise.all(
            openEntries.map(([sid, c]) =>
              this.syncUsageFromUpstream(sid, c, timeZone).catch(() => {}),
            ),
          );
        }
      }
      const aggregated = this.aggregateHubUsageSummary({
        sinceDay,
        untilDay,
        timeZone,
        resolution,
        sinceTime,
        untilTime,
        modelFilter,
        liveOverrides,
      });
      sendRpcSuccess(client, id, aggregated);
      return;
    }

    // ── Control-Plane R2 Attachments & Assets (0 containers woken!) ─────────
    if (tag === WS_METHODS.attachmentsCreateUploadUrl) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const kind = obj.type === "file" ? "file" : "image";
      const name = extractStringField(obj, "name") ?? (kind === "file" ? "file.bin" : "image.png");
      const mimeType =
        extractStringField(obj, "mimeType") ??
        (kind === "file" ? "application/octet-stream" : "image/png");
      const rawSize = typeof obj.sizeBytes === "number" ? Math.floor(obj.sizeBytes) : 1;
      const maxSizeBytes =
        kind === "image" ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
      if (!Number.isFinite(rawSize) || rawSize <= 0 || rawSize > maxSizeBytes) {
        sendRpcFailure(
          client,
          id,
          `Attachment size ${rawSize} exceeds limit (${maxSizeBytes} bytes).`,
        );
        return;
      }
      const sizeBytes = rawSize;
      const ext = inferAttachmentExtension({ type: kind, name, mimeType });
      const attachmentId = createHubPendingAttachmentId({ type: kind, ext });
      const uuid = parseAttachmentUuidFromId(attachmentId);
      const r2Key = r2AttachmentObjectKey(client.orgId, client.userId, attachmentId);
      const signed = await signHubUploadToken(this.env.SESSION_SECRET, {
        orgId: client.orgId,
        userId: client.userId,
        attachmentId,
        type: kind,
        name,
        mimeType,
        sizeBytes,
        ext,
      });
      this.ctx.storage.sql.exec(
        `INSERT INTO hub_attachments (
           attachment_id, uuid, thread_id, r2_key, file_name, mime_type, size_bytes, ext, kind, created_at, uploaded_at, deleted_at
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        attachmentId,
        uuid,
        r2Key,
        name,
        mimeType,
        sizeBytes,
        ext,
        kind,
        Date.now(),
      );
      sendRpcSuccess(client, id, {
        attachmentId,
        relativeUrl: signed.relativeUrl,
        expiresAt: signed.expiresAt,
      });
      return;
    }

    if (tag === WS_METHODS.attachmentsDelete) {
      const attachmentId = extractStringField(payload, "attachmentId");
      if (attachmentId) {
        const record = await this.lookupHubAttachment(attachmentId);
        if (record) {
          this.ctx.storage.sql.exec(
            `UPDATE hub_attachments SET deleted_at = ? WHERE attachment_id = ?`,
            Date.now(),
            record.attachmentId,
          );
          if (this.env.BACKUPS) {
            this.ctx.waitUntil(this.env.BACKUPS.delete(record.r2Key).catch(() => {}));
          }
        }
      }
      sendRpcSuccess(client, id, undefined);
      return;
    }

    if (tag === WS_METHODS.assetsPersistChatAttachments) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const threadId = extractStringField(obj, "threadId") ?? "pending";
      const rawAttachments = Array.isArray(obj.attachments) ? obj.attachments : [];
      const persisted: Array<Record<string, unknown>> = [];
      for (const raw of rawAttachments) {
        if (!raw || typeof raw !== "object") continue;
        const att = raw as Record<string, unknown>;
        const dataUrl = typeof att.dataUrl === "string" ? att.dataUrl : null;
        if (!dataUrl || !this.env.BACKUPS) {
          persisted.push(att);
          continue;
        }
        const decoded = decodeDataUrl(dataUrl);
        if (!decoded) {
          persisted.push(att);
          continue;
        }
        const kind = att.type === "file" ? "file" : "image";
        const name =
          extractStringField(att, "name") ?? (kind === "file" ? "file.bin" : "image.png");
        const mimeType = extractStringField(att, "mimeType") ?? decoded.mimeType;
        const ext = inferAttachmentExtension({ type: kind, name, mimeType });
        const attachmentId =
          extractStringField(att, "id") ?? createHubPendingAttachmentId({ type: kind, ext });
        const uuid = parseAttachmentUuidFromId(attachmentId);
        const r2Key = r2AttachmentObjectKey(client.orgId, client.userId, attachmentId);
        await this.env.BACKUPS.put(r2Key, decoded.bytes, {
          httpMetadata: { contentType: mimeType },
        });
        const now = Date.now();
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO hub_attachments (
             attachment_id, uuid, thread_id, r2_key, file_name, mime_type, size_bytes, ext, kind, created_at, uploaded_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          attachmentId,
          uuid,
          threadId,
          r2Key,
          name,
          mimeType,
          decoded.bytes.byteLength,
          ext,
          kind,
          now,
          now,
        );
        persisted.push({
          type: kind,
          id: attachmentId,
          name,
          mimeType,
          sizeBytes: decoded.bytes.byteLength,
        });
      }
      sendRpcSuccess(client, id, { attachments: persisted });
      return;
    }

    if (tag === WS_METHODS.assetsCreateUrl) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const resource =
        obj.resource && typeof obj.resource === "object"
          ? (obj.resource as Record<string, unknown>)
          : null;
      if (resource?._tag === "attachment") {
        const attachmentId = extractStringField(resource, "attachmentId");
        let record = attachmentId ? await this.lookupHubAttachment(attachmentId) : null;
        if (!record && attachmentId) {
          const candidateThreadId =
            extractStringField(resource, "threadId") ??
            extractStringField(obj, "threadId") ??
            client.activeThreadId;
          if (candidateThreadId && !this.getThreadRow(candidateThreadId)) {
            const access = await orgStub(this.env, client.orgId)
              .getThreadAccess(candidateThreadId, client.userId)
              .catch(() => null);
            if (
              access &&
              (access.role === "view" || access.role === "collaborate") &&
              access.ownerUserId !== client.userId
            ) {
              const ownerRec = await workspaceHubStub(
                this.env,
                hubIdForUserOrg(client.orgId, access.ownerUserId),
              )
                .lookupHubAttachment(attachmentId)
                .catch(() => null);
              if (
                ownerRec &&
                isAttachmentOwnedByThread(ownerRec, candidateThreadId, attachmentId)
              ) {
                record = ownerRec;
              }
            }
          }
        }
        if (record) {
          const fileName = extractStringField(resource, "fileName") ?? record.fileName;
          const mimeType = extractStringField(resource, "mimeType") ?? record.mimeType;
          const disposition =
            resource.disposition === "attachment"
              ? "attachment"
              : resource.disposition === "inline" || record.kind === "image"
                ? "inline"
                : "attachment";
          const signed = await signHubAssetToken(this.env.SESSION_SECRET, {
            orgId: client.orgId,
            userId: client.userId,
            attachmentId: record.attachmentId,
            r2Key: record.r2Key,
            fileName,
            mimeType,
            disposition,
          });
          sendRpcSuccess(client, id, {
            relativeUrl: signed.relativeUrl,
            expiresAt: signed.expiresAt,
          });
          return;
        }
      }
      if (resource?._tag === "project-favicon") {
        // Sidebar favicon probes must never wake sleeping thread VMs.
        sendRpcSuccess(client, id, {
          relativeUrl: "/api/assets/project-favicon-missing",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
        return;
      }
    }

    // ── Control-Plane Scheduled Tasks (DO SQLite + Alarms, 0 containers!) ───
    if (tag === WS_METHODS.scheduledTasksSubscribe) {
      client.scheduledTaskSubReqIds.add(id);
      sendRpcChunk(client, id, [{ tasks: this.listStoredScheduledTasks(), timeZone: "UTC" }]);
      return;
    }

    if (tag === WS_METHODS.scheduledTasksUpsert) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const existingId = extractStringField(obj, "id");
      const existing = existingId ? this.getStoredScheduledTask(existingId) : null;
      if (obj.requireExisting === true && !existing) {
        sendRpcFailure(client, id, "Scheduled task was not found.");
        return;
      }
      let task: StoredScheduledTask;
      try {
        task = buildScheduledTaskFromUpsert({
          payload: obj,
          existing,
          nowMs: Date.now(),
        });
      } catch (err) {
        sendRpcFailure(client, id, err instanceof Error ? err.message : String(err));
        return;
      }
      this.saveStoredScheduledTask(task);
      this.broadcastScheduledTasks();
      await this.recomputeScheduledTaskAlarm();
      sendRpcSuccess(client, id, { task });
      return;
    }

    if (tag === WS_METHODS.scheduledTasksSetEnabled) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const taskId = extractStringField(obj, "id");
      const existing = taskId ? this.getStoredScheduledTask(taskId) : null;
      if (!existing) {
        sendRpcFailure(client, id, "Scheduled task was not found.");
        return;
      }
      const enabled = Boolean(obj.enabled);
      const nowMs = Date.now();
      const nextRunMs = enabled ? computeNextRunAtMs(existing.schedule, nowMs) : null;
      const updated: StoredScheduledTask = {
        ...existing,
        enabled,
        nextRunAt: nextRunMs ? new Date(nextRunMs).toISOString() : null,
        updatedAt: new Date(nowMs).toISOString(),
      };
      this.saveStoredScheduledTask(updated);
      this.broadcastScheduledTasks();
      await this.recomputeScheduledTaskAlarm();
      sendRpcSuccess(client, id, { task: updated });
      return;
    }

    if (tag === WS_METHODS.scheduledTasksDelete) {
      const taskId = extractStringField(payload, "id");
      if (!taskId) {
        sendRpcFailure(client, id, "Scheduled task id is required.");
        return;
      }
      this.ctx.storage.sql.exec(`DELETE FROM scheduled_tasks WHERE id = ?`, taskId);
      this.broadcastScheduledTasks();
      await this.recomputeScheduledTaskAlarm();
      sendRpcSuccess(client, id, { id: taskId });
      return;
    }

    if (tag === WS_METHODS.scheduledTasksRunNow) {
      const taskId = extractStringField(payload, "id");
      const existing = taskId ? this.getStoredScheduledTask(taskId) : null;
      if (!existing) {
        sendRpcFailure(client, id, "Scheduled task was not found.");
        return;
      }
      const result = await this.runScheduledTaskInSandbox(existing, {
        orgId: client.orgId,
        userId: client.userId,
        brokerOrigin: client.brokerOrigin,
      });
      sendRpcSuccess(client, id, { task: result });
      return;
    }

    if (tag === WS_METHODS.scheduledTasksListWebhookDeliveries) {
      sendRpcSuccess(client, id, { deliveries: [] });
      return;
    }

    if (tag === WS_METHODS.scheduledTasksRotateWebhookToken) {
      sendRpcFailure(
        client,
        id,
        "Webhook-triggered scheduled tasks are not supported in Dockyard Cloud.",
      );
      return;
    }

    // ── Control-Plane Authoritative Projects & Folders (OrgDO, 0 containers!) ─
    if (tag === WS_METHODS.projectsMutate) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const mType = extractStringField(obj, "type");
      const projectId = extractStringField(obj, "projectId");
      if (mType === "project.create") {
        const workspaceRoot = extractStringField(obj, "workspaceRoot");
        const scriptsJson = Array.isArray(obj.scripts) ? JSON.stringify(obj.scripts) : undefined;
        const createMeta: Record<string, unknown> = {};
        if ("defaultModelSelection" in obj) {
          createMeta.defaultModelSelection = obj.defaultModelSelection;
        }
        if (Array.isArray(obj.trackedFolders)) {
          createMeta.trackedFolders = obj.trackedFolders;
        }
        const created = await orgStub(this.env, client.orgId).createProject({
          ...(projectId ? { projectId } : {}),
          title: extractStringField(obj, "title") ?? "workspace",
          ...(workspaceRoot ? { workspaceRoot } : {}),
          ...(scriptsJson !== undefined ? { scriptsJson } : {}),
          ...(Object.keys(createMeta).length > 0
            ? { metadataJson: JSON.stringify(createMeta) }
            : {}),
        });
        await this.notifyProjectAdded(created);
        sendRpcSuccess(client, id, projectToShell(created));
        return;
      }
      if (mType === "project.update" && projectId) {
        const title = extractStringField(obj, "title");
        const workspaceRoot = extractStringField(obj, "workspaceRoot");
        const scriptsJson = Array.isArray(obj.scripts) ? JSON.stringify(obj.scripts) : undefined;
        const metadataPatch: Record<string, unknown> = {};
        if ("defaultModelSelection" in obj) {
          metadataPatch.defaultModelSelection = obj.defaultModelSelection;
        }
        if ("autoPull" in obj) metadataPatch.autoPull = obj.autoPull;
        if ("projectIcon" in obj) metadataPatch.projectIcon = obj.projectIcon;
        if ("faviconPath" in obj) metadataPatch.faviconPath = obj.faviconPath;
        if ("defaultThreadEnvMode" in obj) {
          metadataPatch.defaultThreadEnvMode = obj.defaultThreadEnvMode;
        }
        if (Array.isArray(obj.trackedFolders)) {
          metadataPatch.trackedFolders = obj.trackedFolders;
        }
        if ("pinned" in obj) {
          metadataPatch.pinnedAt = obj.pinned ? new Date().toISOString() : null;
        }
        if ("archived" in obj) {
          metadataPatch.archivedAt = obj.archived ? new Date().toISOString() : null;
        }
        const trackFolders = Array.isArray(obj.trackFolders)
          ? (obj.trackFolders as ReadonlyArray<Record<string, unknown>>)
          : undefined;
        const untrackFolders = Array.isArray(obj.untrackFolders)
          ? (obj.untrackFolders as ReadonlyArray<string>)
          : undefined;
        const updated = await orgStub(this.env, client.orgId).updateProject({
          projectId,
          ...(title ? { title } : {}),
          ...(workspaceRoot ? { workspaceRoot } : {}),
          ...(scriptsJson !== undefined ? { scriptsJson } : {}),
          ...(Object.keys(metadataPatch).length > 0 ? { metadataPatch } : {}),
          ...(trackFolders ? { trackFolders } : {}),
          ...(untrackFolders ? { untrackFolders } : {}),
        });
        if (!updated) {
          sendRpcFailure(client, id, `Project '${projectId}' not found.`);
          return;
        }
        await this.notifyProjectAdded(updated);
        sendRpcSuccess(client, id, projectToShell(updated));
        return;
      }
      if (mType === "project.delete" && projectId) {
        const org = orgStub(this.env, client.orgId);
        const existing = await org.getProject(projectId);
        if (!existing) {
          sendRpcFailure(client, id, `Project '${projectId}' not found.`);
          return;
        }
        const force = obj.force === true;
        const members = await org.listMembers();
        if (!force) {
          const [selfHasThreads, hasSharedThreads, memberChecks] = await Promise.all([
            this.hasThreadsForProject(projectId),
            org.hasSharedThreadsForProject(projectId),
            Promise.all(
              members
                .filter((m) => m.status === "active" && m.userId !== client.userId)
                .map((m) =>
                  workspaceHubStub(this.env, hubIdForUserOrg(client.orgId, m.userId))
                    .hasThreadsForProject(projectId)
                    .catch(() => false),
                ),
            ),
          ]);
          if (selfHasThreads || hasSharedThreads || memberChecks.some(Boolean)) {
            sendRpcFailure(
              client,
              id,
              `Cannot delete project '${projectId}' while active or archived threads exist; pass force=true to override.`,
            );
            return;
          }
        }
        await org.deleteProject(projectId);
        await this.notifyProjectRemoved(projectId);
        this.ctx.waitUntil(
          Promise.all(
            members
              .filter((m) => m.status === "active" && m.userId !== client.userId)
              .map((m) =>
                workspaceHubStub(this.env, hubIdForUserOrg(client.orgId, m.userId))
                  .notifyProjectRemoved(projectId)
                  .catch(() => {}),
              ),
          ),
        );
        sendRpcSuccess(client, id, {
          ...projectToShell(existing),
          deletedAt: new Date().toISOString(),
        });
        return;
      }
    }

    if (tag === WS_METHODS.projectsCreateNew) {
      const name = extractStringField(payload, "name") ?? "project";
      const created = await orgStub(this.env, client.orgId).createProject({
        title: name,
      });
      await this.notifyProjectAdded(created);
      sendRpcSuccess(client, id, {
        projectId: created.id,
        workspaceRoot: created.workspaceRoot,
      });
      return;
    }

    if (tag === WS_METHODS.workspaceListFolders) {
      const projectId = extractStringField(payload, "projectId");
      const project = projectId
        ? await orgStub(this.env, client.orgId).getProject(projectId)
        : null;
      sendRpcSuccess(client, id, {
        folders: project
          ? [
              {
                name: project.title,
                path: project.workspaceRoot,
                state: project.repoFullName ? "git" : "plain",
                discovered: true,
              },
            ]
          : [],
      });
      return;
    }

    if (tag === WS_METHODS.workspaceScanFolders) {
      const workspaceRoot = extractStringField(payload, "workspaceRoot") ?? "/workspace";
      const project = await orgStub(this.env, client.orgId).getProjectByWorkspaceRoot(
        workspaceRoot,
      );
      sendRpcSuccess(client, id, {
        workspaceRoot,
        isGitRepository: Boolean(project?.repoFullName),
        codeWorkspaceFile: null,
        folders: [],
      });
      return;
    }

    if (tag === WS_METHODS.workspaceLayoutCommands) {
      sendRpcSuccess(client, id, { commands: [] });
      return;
    }

    // ── Control-Plane Direct GitHub API (0 containers woken!) ───────────────
    if (tag === WS_METHODS.serverDiscoverSourceControl) {
      const auth = await this.resolveGitHubAuth(client.orgId, client.userId);
      sendRpcSuccess(
        client,
        id,
        buildCloudSourceControlDiscovery({
          githubLogin: auth.login,
          hasToken: Boolean(auth.token),
        }),
      );
      return;
    }

    if (tag === WS_METHODS.vcsListRefs && !client.activeThreadId) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const cwd = extractStringField(obj, "cwd");
      const cwdThreadId = extractThreadIdFromWorkspacePath(cwd);
      if (!cwdThreadId && cwd) {
        const project = await orgStub(this.env, client.orgId).getProjectByWorkspaceRoot(cwd);
        if (project?.repoFullName) {
          const auth = await this.resolveGitHubAuth(
            client.orgId,
            client.userId,
            project.repoFullName,
          );
          const query = extractStringField(obj, "query");
          const result = await fetchGitHubRepoRefs({
            token: auth.token,
            repoFullName: project.repoFullName,
            defaultBranch: project.defaultBranch,
            ...(query ? { query } : {}),
          });
          sendRpcSuccess(client, id, result);
          return;
        }
        sendRpcSuccess(client, id, {
          isAtRepositoryRoot: true,
          refs: [],
          isRepo: false,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        });
        return;
      }
    }

    if (tag === WS_METHODS.pullRequestsList) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const projects = await orgStub(this.env, client.orgId).listProjects(false);
      const auth = await this.resolveGitHubAuth(
        client.orgId,
        client.userId,
        projects.find((p) => p.repoFullName)?.repoFullName ?? null,
      );
      const state = extractStringField(obj, "state");
      const result = await fetchGitHubPullRequestsForProjects({
        token: auth.token,
        viewerLogin: auth.login,
        projects,
        ...(state ? { state } : {}),
        projectId: extractStringField(obj, "projectId"),
        projectIds: Array.isArray(obj.projectIds) ? (obj.projectIds as Array<string>) : null,
        query: extractStringField(obj, "query"),
      });
      sendRpcSuccess(client, id, result);
      return;
    }

    if (tag === WS_METHODS.issuesList) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const projects = await orgStub(this.env, client.orgId).listProjects(false);
      const auth = await this.resolveGitHubAuth(
        client.orgId,
        client.userId,
        projects.find((p) => p.repoFullName)?.repoFullName ?? null,
      );
      const state = extractStringField(obj, "state");
      const result = await fetchGitHubIssuesForProjects({
        token: auth.token,
        viewerLogin: auth.login,
        projects,
        ...(state ? { state } : {}),
        projectId: extractStringField(obj, "projectId"),
        projectIds: Array.isArray(obj.projectIds) ? (obj.projectIds as Array<string>) : null,
        query: extractStringField(obj, "query"),
      });
      sendRpcSuccess(client, id, result);
      return;
    }

    if (tag === WS_METHODS.pullRequestsLinkedThreads || tag === WS_METHODS.issuesLinkedThreads) {
      sendRpcSuccess(client, id, { threads: [] });
      return;
    }

    if (tag === WS_METHODS.pullRequestsListStats) {
      sendRpcSuccess(client, id, { stats: [] });
      return;
    }

    if (tag === WS_METHODS.pullRequestsReportState) {
      sendRpcSuccess(client, id, undefined);
      return;
    }

    if (tag === WS_METHODS.serverListTextGeneratorModels) {
      sendRpcSuccess(client, id, { models: [] });
      return;
    }

    if (
      tag === WS_METHODS.serverRunStorageCleanup ||
      tag === WS_METHODS.serverReclaimDatabaseSpace
    ) {
      sendRpcSuccess(client, id, { deletedBytes: 0, reclaimedBytes: 0 });
      return;
    }

    if (tag === WS_METHODS.sourceControlAppAccess) {
      sendRpcSuccess(client, id, { status: "signed-out" });
      return;
    }

    if (tag === WS_METHODS.sourceControlStarred || tag === WS_METHODS.sourceControlStar) {
      sendRpcSuccess(client, id, { starred: false });
      return;
    }

    if (tag === WS_METHODS.serverReportClientActivity) {
      sendRpcSuccess(client, id, undefined);
      return;
    }

    if (tag === WS_METHODS.serverGetProviderRuntimeModeLimits) {
      sendRpcSuccess(client, id, { limits: [] });
      return;
    }

    if (tag === WS_METHODS.issueTrackersList) {
      sendRpcSuccess(client, id, { trackers: [], bindings: {} });
      return;
    }

    if (tag === WS_METHODS.serverGetNpmRelease) {
      sendRpcSuccess(client, id, null);
      return;
    }

    if (tag === WS_METHODS.previewReportProfiles || tag === WS_METHODS.previewReportStatus) {
      let targetConn: UpstreamConnection | null = null;
      if (client.activeThreadId) {
        const activeRow = this.getThreadRow(client.activeThreadId);
        if (activeRow) {
          const up = this.upstreams.get(activeRow.sandbox_id);
          if (up && !up.closed && up.ws.readyState === 1) targetConn = up;
        }
      }
      if (!targetConn) {
        for (const up of this.upstreams.values()) {
          if (!up.isForeign && !up.closed && up.ws.readyState === 1) {
            targetConn = up;
            break;
          }
        }
      }
      if (targetConn) {
        const res = await this.callUpstreamRpcOnce(targetConn, tag, payload);
        sendRpcSuccess(client, id, res);
        return;
      }
      sendRpcSuccess(client, id, undefined);
      return;
    }

    // Projects live in OrgDO, so the scratch project must too or the shell never lists it.
    if (tag === WS_METHODS.projectsEnsureScratch) {
      const project = await orgStub(this.env, client.orgId).createProject({
        title: "Scratch",
        workspaceRoot: "/workspace/scratch",
      });
      await this.notifyProjectAdded(project);
      sendRpcSuccess(client, id, { projectId: project.id });
      return;
    }

    if (tag === WS_METHODS.previewList && !client.activeThreadId) {
      sendRpcSuccess(client, id, { sessions: [] });
      return;
    }

    // Read-only thread index queries answered straight from WorkspaceHubDO SQLite (0 containers!)
    if (tag === ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot) {
      const orgProjects = await orgStub(this.env, client.orgId).listProjects(false);
      const archivedThreads: Array<Record<string, unknown>> = [];
      for (const row of this.listArchivedThreadRows()) {
        if (!row.shell_json) continue;
        try {
          archivedThreads.push(JSON.parse(row.shell_json) as Record<string, unknown>);
        } catch {}
      }
      sendRpcSuccess(client, id, {
        schemaVersion: 2,
        snapshotSequence: this.readMeta().shell_seq,
        projects: orgProjects.map(projectToShell),
        threads: archivedThreads,
      });
      return;
    }
    if (tag === ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads) {
      const obj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const beforeObj =
        obj.before && typeof obj.before === "object"
          ? (obj.before as Record<string, unknown>)
          : null;
      const beforeSettledAt =
        extractStringField(beforeObj, "settledAt") ?? extractStringField(obj, "beforeSettledAt");
      const beforeThreadId = extractStringField(beforeObj, "threadId");
      const projectIdsArr = Array.isArray(obj.projectIds)
        ? obj.projectIds.filter((p): p is string => typeof p === "string" && p.length > 0)
        : null;
      const filterProjectId = extractStringField(obj, "projectId");
      const allowedProjects =
        projectIdsArr && projectIdsArr.length > 0
          ? new Set(projectIdsArr)
          : filterProjectId
            ? new Set([filterProjectId])
            : null;
      const limit =
        typeof obj.limit === "number" && Number.isFinite(obj.limit)
          ? Math.max(0, Math.min(50, Math.floor(obj.limit)))
          : 50;
      const settledThreads: Array<Record<string, unknown>> = [];
      const countByProject = new Map<string, number>();
      for (const row of this.listActiveThreadRows()) {
        if (!row.shell_json) continue;
        try {
          const shell = JSON.parse(row.shell_json) as Record<string, unknown>;
          const settledAt = extractStringField(shell, "settledAt");
          if (!settledAt) continue;
          if (beforeSettledAt) {
            if (settledAt > beforeSettledAt) continue;
            if (settledAt === beforeSettledAt) {
              if (!beforeThreadId || row.thread_id <= beforeThreadId) continue;
            }
          }
          if (allowedProjects && !allowedProjects.has(row.project_id)) continue;
          countByProject.set(row.project_id, (countByProject.get(row.project_id) ?? 0) + 1);
          if (limit > 0) {
            settledThreads.push(shell);
          }
        } catch {
          // ignore
        }
      }
      settledThreads.sort((a, b) => {
        const cmpTime = String(b.settledAt ?? "").localeCompare(String(a.settledAt ?? ""));
        if (cmpTime !== 0) return cmpTime;
        return String(a.id ?? "").localeCompare(String(b.id ?? ""));
      });
      sendRpcSuccess(client, id, {
        snapshotSequence: this.readMeta().shell_seq,
        threads: limit === 0 ? [] : settledThreads.slice(0, limit),
        counts: [...countByProject.entries()].map(([projectId, count]) => ({ projectId, count })),
      });
      return;
    }
    if (tag === ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds) {
      const targetWorktreePath = extractStringField(payload, "worktreePath");
      const filterProjectId = extractStringField(payload, "projectId");
      const threadIds: Array<string> = [];
      for (const row of this.listActiveThreadRows()) {
        if (filterProjectId && row.project_id !== filterProjectId) continue;
        if (!row.shell_json) continue;
        try {
          const shell = JSON.parse(row.shell_json) as Record<string, unknown>;
          const wt = extractStringField(shell, "worktreePath");
          if (!wt) continue;
          if (targetWorktreePath && wt !== targetWorktreePath) continue;
          threadIds.push(row.thread_id);
        } catch {
          // ignore
        }
      }
      sendRpcSuccess(client, id, { threadIds });
      return;
    }
    if (tag === ORCHESTRATION_V2_WS_METHODS.getThreadTitles) {
      const ids = Array.isArray((payload as { threadIds?: unknown })?.threadIds)
        ? (payload as { threadIds: Array<string> }).threadIds
        : [];
      const titles: Record<string, string> = {};
      for (const tid of ids) {
        const row = this.getThreadRow(tid);
        if (row?.shell_json) {
          try {
            const parsed = JSON.parse(row.shell_json) as { title?: string };
            if (parsed.title) titles[tid] = parsed.title;
          } catch {}
        }
      }
      sendRpcSuccess(client, id, titles);
      return;
    }
    if (tag === ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata) {
      const ids = Array.isArray((payload as { threadIds?: unknown })?.threadIds)
        ? (payload as { threadIds: Array<string> }).threadIds
        : [];
      const metaMap: Record<string, { title: string; projectId: string | null }> = {};
      for (const tid of ids) {
        const row = this.getThreadRow(tid);
        if (row?.shell_json) {
          try {
            const parsed = JSON.parse(row.shell_json) as { title?: string; projectId?: string };
            metaMap[tid] = {
              title: parsed.title ?? "Thread",
              projectId: parsed.projectId ?? row.project_id ?? null,
            };
          } catch {}
        }
      }
      sendRpcSuccess(client, id, metaMap);
      return;
    }
    if (tag === ORCHESTRATION_V2_WS_METHODS.getThreadFamily) {
      const threadId = extractStringField(payload, "threadId");
      const row = threadId ? this.getThreadRow(threadId) : null;
      const rootId = row?.root_thread_id ?? threadId;
      const familyThreads: Array<Record<string, unknown>> = [];
      if (rootId) {
        const rows = this.ctx.storage.sql
          .exec<ThreadRegistryRow>(
            `SELECT * FROM thread_registry
             WHERE deleted_at IS NULL AND shell_json IS NOT NULL
               AND (thread_id = ? OR root_thread_id = ? OR parent_thread_id = ?)
             ORDER BY created_at ASC`,
            rootId,
            rootId,
            rootId,
          )
          .toArray();
        for (const r of rows) {
          if (!r.shell_json) continue;
          try {
            familyThreads.push(JSON.parse(r.shell_json) as Record<string, unknown>);
          } catch {}
        }
      }
      sendRpcSuccess(client, id, {
        snapshotSequence: this.readMeta().shell_seq,
        threads: familyThreads,
      });
      return;
    }
    if (tag === ORCHESTRATION_V2_WS_METHODS.searchThreads) {
      const query = (extractStringField(payload, "query") ?? "").toLowerCase();
      const matches: Array<Record<string, unknown>> = [];
      const threads: Array<Record<string, unknown>> = [];
      for (const row of this.listActiveThreadRows()) {
        if (!row.shell_json) continue;
        try {
          const shell = JSON.parse(row.shell_json) as Record<string, unknown>;
          const title = String(shell.title ?? "");
          const searchBody = row.search_text ?? "";
          const titleMatched = !query || title.toLowerCase().includes(query);
          const bodyIdx = query && !titleMatched ? searchBody.toLowerCase().indexOf(query) : -1;
          if (titleMatched || bodyIdx >= 0) {
            let snippet = title.slice(0, 240);
            if (!titleMatched && bodyIdx >= 0) {
              const start = Math.max(0, bodyIdx - 60);
              const end = Math.min(searchBody.length, bodyIdx + query.length + 140);
              snippet = searchBody.slice(start, end).replace(/\s+/g, " ").trim();
            }
            threads.push(shell);
            matches.push({
              threadId: row.thread_id,
              projectId: row.project_id,
              source: "user",
              snippet,
              messageCreatedAt: typeof shell.updatedAt === "string" ? shell.updatedAt : null,
            });
          }
        } catch {}
      }
      sendRpcSuccess(client, id, {
        matches: matches.slice(0, 50),
        snapshotSequence: this.readMeta().shell_seq,
        threads: threads.slice(0, 50),
      });
      return;
    }

    // Background subscriptions that should never wake sleeping containers on initial page load
    if (tag === WS_METHODS.peerLinksList || tag === WS_METHODS.peerLinksNames) {
      sendRpcSuccess(client, id, { links: [] });
      return;
    }
    if (tag === WS_METHODS.workflowsCounts) {
      sendRpcSuccess(client, id, { needsYou: 0, active: 0, total: 0 });
      return;
    }
    if (
      tag === WS_METHODS.serverGetStorageCleanupReport ||
      tag === WS_METHODS.serverGetDatabaseStorage
    ) {
      sendRpcChunk(client, id, [null]);
      return;
    }
    if (tag === WS_METHODS.subscribePreviewEvents) {
      client.previewSubReqIds.add(id);
      for (const up of this.upstreams.values()) {
        this.ensureUpstreamPreviewSubscription(up);
      }
      return;
    }
    if (
      !client.activeThreadId &&
      (tag === WS_METHODS.subscribeDiscoveredLocalServers ||
        tag === WS_METHODS.subscribeTerminalMetadata ||
        tag === WS_METHODS.subscribeResourceTelemetry)
    ) {
      return;
    }

    const routePolicy = getRpcRoutePolicy(tag);
    if (routePolicy === "quiet_stream") {
      return;
    }
    if (routePolicy === "unsupported") {
      sendRpcFailure(client, id, `'${tag}' is only available in local/desktop T3 Code.`);
      return;
    }

    // ── Instant Hub-Authoritative Thread Organization (0 sleeping containers woken) ─
    if (
      tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand &&
      payload &&
      typeof payload === "object"
    ) {
      const cmdObj = payload as Record<string, unknown>;
      const cmdType = extractStringField(cmdObj, "type") ?? "";
      const cmdThreadId = extractStringField(cmdObj, "threadId");
      if (
        cmdThreadId &&
        isMiniOrbThreadId(cmdThreadId) &&
        (cmdType === "thread.delete" || cmdType === "thread.archive")
      ) {
        sendRpcSuccess(client, id, {
          commandId: extractStringField(cmdObj, "commandId") ?? crypto.randomUUID(),
          sequence: this.readMeta().shell_seq,
        });
        return;
      }
      if (cmdThreadId && cmdType === "thread.delete" && cmdObj.onlyIfUnused === true) {
        const existingRow = this.getThreadRow(cmdThreadId);
        if (existingRow?.shell_json) {
          try {
            const shell = JSON.parse(existingRow.shell_json) as Record<string, unknown>;
            const knownInUse =
              shell.persistentIdentity != null ||
              Number(shell.itemCount ?? 0) > 0 ||
              shell.latestRunId != null ||
              shell.status === "running";
            if (knownInUse) {
              sendRpcSuccess(client, id, {
                commandId: extractStringField(cmdObj, "commandId") ?? crypto.randomUUID(),
                sequence: this.readMeta().shell_seq,
              });
              return;
            }
          } catch {
            // Fall through to the authoritative thread store.
          }
        }
      }
      if (cmdThreadId && this.applyHubThreadOrganization(cmdThreadId, cmdType, cmdObj)) {
        const existingRow = this.getThreadRow(cmdThreadId);
        const sandboxId = existingRow?.sandbox_id ?? null;
        if (sandboxId) {
          const openUpstream = this.upstreams.get(sandboxId);
          if (openUpstream && !openUpstream.closed && openUpstream.ws.readyState === 1) {
            this.ctx.waitUntil(
              this.callUpstreamRpcOnce(openUpstream, tag, payload).catch(() => {
                this.enqueuePendingOrgOp(cmdThreadId, cmdType, cmdObj);
              }),
            );
          } else if (cmdType !== "thread.delete") {
            this.enqueuePendingOrgOp(cmdThreadId, cmdType, cmdObj);
          } else {
            const remaining = this.ctx.storage.sql
              .exec<{ count: number }>(
                `SELECT COUNT(*) AS count FROM thread_registry WHERE sandbox_id = ? AND deleted_at IS NULL`,
                sandboxId,
              )
              .toArray()[0];
            if ((remaining?.count ?? 0) > 0) {
              this.enqueuePendingOrgOp(cmdThreadId, cmdType, cmdObj);
            }
          }
          if (cmdType === "thread.delete") {
            this.purgeSandboxIfUnused(sandboxId);
          }
        }
        sendRpcSuccess(client, id, {
          commandId: extractStringField(cmdObj, "commandId") ?? crypto.randomUUID(),
          sequence: this.readMeta().shell_seq,
        });
        return;
      }
    }

    // Never wake sleeping thread VMs for passive sidebar/draft VCS or project file probes.
    if (
      tag === WS_METHODS.subscribeVcsBranch ||
      tag === WS_METHODS.subscribeVcsStatus ||
      tag === WS_METHODS.vcsRefreshBranch ||
      tag === WS_METHODS.vcsRefreshStatus ||
      tag === WS_METHODS.projectsReadFile ||
      tag === WS_METHODS.projectsListEntries ||
      tag === WS_METHODS.projectsSearchEntries
    ) {
      const probeObj =
        payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const probeCwd =
        extractStringField(probeObj, "cwd") ?? extractStringField(probeObj, "workspaceRoot");
      const probeCwdThreadId = extractThreadIdFromWorkspacePath(probeCwd);
      const activeRow = client.activeThreadId ? this.getThreadRow(client.activeThreadId) : null;
      const isActiveForeignThread = Boolean(
        !activeRow &&
        client.activeThreadId &&
        (client.activeForeignUpstreamKey ||
          this.foreignThreadOwnerByThreadId.has(client.activeThreadId)),
      );
      const activeProject = activeRow?.project_id
        ? await orgStub(this.env, client.orgId).getProject(activeRow.project_id)
        : null;
      const isActiveDurablePi = Boolean(activeRow && isDurablePiSandboxId(activeRow.sandbox_id));
      const matchesActiveThreadWorkspace = Boolean(
        activeRow &&
        probeCwd &&
        ((activeProject?.workspaceRoot &&
          (probeCwd === activeProject.workspaceRoot ||
            probeCwd.startsWith(`${activeProject.workspaceRoot}/`))) ||
          (isActiveDurablePi &&
            (probeCwd === "/workspace/scratch" || probeCwd.startsWith("/workspace/scratch/")))),
      );
      const activeUpstreamOpen = Boolean(
        activeRow &&
        this.upstreams.get(activeRow.sandbox_id) &&
        !this.upstreams.get(activeRow.sandbox_id)!.closed &&
        this.upstreams.get(activeRow.sandbox_id)!.ws.readyState === 1,
      );
      const skipWakeForVcsRefresh =
        !isActiveDurablePi &&
        (tag === WS_METHODS.vcsRefreshBranch || tag === WS_METHODS.vcsRefreshStatus) &&
        !probeCwdThreadId &&
        (!matchesActiveThreadWorkspace || !activeUpstreamOpen);
      if (
        !isActiveForeignThread &&
        ((!probeCwdThreadId && !matchesActiveThreadWorkspace) || skipWakeForVcsRefresh)
      ) {
        if (tag === WS_METHODS.subscribeVcsBranch) {
          const project = probeCwd
            ? await orgStub(this.env, client.orgId).getProjectByWorkspaceRoot(probeCwd)
            : null;
          sendRpcChunk(client, id, [
            {
              refName: project?.repoFullName ? (project.defaultBranch ?? "main") : null,
              isRepo: Boolean(project?.repoFullName),
            },
          ]);
          return;
        }
        if (tag === WS_METHODS.subscribeVcsStatus) {
          return;
        }
        if (tag === WS_METHODS.vcsRefreshBranch) {
          sendRpcSuccess(client, id, undefined);
          return;
        }
        if (tag === WS_METHODS.vcsRefreshStatus) {
          const project = probeCwd
            ? await orgStub(this.env, client.orgId).getProjectByWorkspaceRoot(probeCwd)
            : null;
          const isRepo = Boolean(project?.repoFullName);
          sendRpcSuccess(client, id, {
            isRepo,
            hasPrimaryRemote: isRepo,
            isDefaultRef: true,
            refName: isRepo ? (project?.defaultBranch ?? "main") : null,
            hasWorkingTreeChanges: false,
            workingTree: {
              ...(probeCwd ? { rootPath: probeCwd } : {}),
              files: [],
              insertions: 0,
              deletions: 0,
            },
            hasUpstream: isRepo,
            aheadCount: 0,
            behindCount: 0,
            pr: null,
          });
          return;
        }
        if (tag === WS_METHODS.projectsReadFile) {
          sendRpcFailure(client, id, "File not available until a thread sandbox is active.");
          return;
        }
        if (tag === WS_METHODS.projectsListEntries || tag === WS_METHODS.projectsSearchEntries) {
          sendRpcSuccess(client, id, { entries: [], truncated: false });
          return;
        }
      }
    }

    // ── Per-Thread Container Routing (1 container per thread!) ──────────────
    const target = await this.resolveTargetThreadForRpc(client, frame);
    if (!target) {
      // Non-thread workspace probes (e.g. git/vcs status before any thread exists)
      if (tag === WS_METHODS.subscribeVcsStatus || tag === WS_METHODS.subscribeVcsBranch) {
        return;
      }
      sendRpcFailure(client, id, `No active thread sandbox for RPC '${tag}'.`);
      return;
    }

    const existingRow =
      target.existingRow !== undefined ? target.existingRow : this.getThreadRow(target.threadId);
    const isHubUtilityTarget = target.threadId.startsWith("org-util-");
    if (
      !target.isThreadCreate &&
      (!existingRow || existingRow.deleted_at !== null) &&
      !isHubUtilityTarget
    ) {
      const access = await orgStub(this.env, client.orgId)
        .getThreadAccess(target.threadId, client.userId)
        .catch(() => null);
      if (
        access &&
        (access.role === "view" || access.role === "collaborate") &&
        access.ownerUserId !== client.userId
      ) {
        this.foreignThreadOwnerByThreadId.set(target.threadId, access.ownerUserId);
        const foreignCtx = {
          orgId: client.orgId,
          ownerUserId: access.ownerUserId,
          principalUserId: client.userId,
          threadId: target.threadId,
          brokerOrigin: client.brokerOrigin,
        };
        let foreign = await this.getOrOpenForeignUpstream(foreignCtx);
        await foreign.conn.ready;
        if (tag === ORCHESTRATION_V2_WS_METHODS.subscribeThread) {
          const prevForeignKey = client.activeForeignUpstreamKey;
          client.activeThreadId = target.threadId;
          client.activeForeignUpstreamKey = foreign.key;
          if (prevForeignKey && prevForeignKey !== foreign.key) {
            this.pruneUnusedUpstreams();
          }
        }
        const sendToForeign = (conn: UpstreamConnection, key: string) => {
          const upstreamId = this.nextUpstreamReqId++;
          conn.upstreamToClient.set(upstreamId, {
            client,
            clientReqId: id,
            tag,
            threadId: target.threadId,
          });
          client.clientToUpstream.set(id, { sandboxId: key, upstreamId, conn });
          sendUpstreamJsonFrame(conn.ws, {
            ...frame,
            id: upstreamId,
          });
        };
        try {
          sendToForeign(foreign.conn, foreign.key);
        } catch {
          this.upstreams.delete(foreign.key);
          foreign = await this.getOrOpenForeignUpstream(foreignCtx);
          await foreign.conn.ready;
          sendToForeign(foreign.conn, foreign.key);
        }
        return;
      }
      if (client.activeThreadId === target.threadId) {
        client.activeThreadId = null;
        client.activeForeignUpstreamKey = null;
        this.pruneUnusedUpstreams();
      }
      sendRpcFailure(client, id, `Thread '${target.threadId}' was not found.`);
      return;
    }
    const payloadModelSelection =
      payload && typeof payload === "object" && "modelSelection" in payload
        ? (payload as Record<string, unknown>).modelSelection
        : undefined;
    let sandboxId =
      existingRow?.sandbox_id ??
      target.coLocateSandboxId ??
      (await this.resolveSandboxIdForNewThread(
        client.orgId,
        client.userId,
        target.threadId,
        payloadModelSelection,
      ));

    if (target.isThreadCreate) {
      if (!target.coLocateSandboxId) {
        client.activeThreadId = target.threadId;
        client.activeProjectId = target.projectId;
      }
      const now = Date.now();
      // If a draft thread was prewarmed on a VM sandbox before the user picked Pi (Durable) (or vice versa),
      // swap it cleanly to the matching compute DO and release the unused prewarmed sandbox.
      if (existingRow?.prewarmed_only === 1 && !target.coLocateSandboxId) {
        const desiredSandboxId = await this.resolveSandboxIdForNewThread(
          client.orgId,
          client.userId,
          target.threadId,
          payloadModelSelection,
        );
        if (
          isDurablePiSandboxId(desiredSandboxId) !== isDurablePiSandboxId(existingRow.sandbox_id)
        ) {
          const oldSandboxId = existingRow.sandbox_id;
          sandboxId = desiredSandboxId;
          this.ctx.storage.sql.exec(
            `UPDATE thread_registry SET sandbox_id = ?, prewarmed_only = 0, updated_at = ? WHERE thread_id = ?`,
            sandboxId,
            now,
            target.threadId,
          );
          this.purgeSandboxIfUnused(oldSandboxId);
        }
      }
      let forkSnapshot: {
        readonly snapshotId: string;
        readonly snapshotImage: string;
        readonly daemonToken?: string | null;
      } | null = null;
      if (target.forkSourceThreadId && !target.coLocateSandboxId) {
        const sourceSandboxId = await this.getThreadSandboxId(
          client.orgId,
          target.forkSourceThreadId,
        );
        if (!sourceSandboxId) {
          sendRpcFailure(client, id, `Source thread '${target.forkSourceThreadId}' was not found.`);
          return;
        }
        const allowCached = this.forkSnapshotValid.has(sourceSandboxId);
        forkSnapshot = await threadComputeStub(this.env, sourceSandboxId).snapshotForFork(
          allowCached,
        );
      }

      if (!existingRow) {
        const parentRow = target.parentThreadId ? this.getThreadRow(target.parentThreadId) : null;
        this.ctx.storage.sql.exec(
          `INSERT INTO thread_registry (thread_id, project_id, sandbox_id, parent_thread_id, root_thread_id, prewarmed_only, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
          target.threadId,
          target.projectId ?? parentRow?.project_id ?? "unknown",
          sandboxId,
          target.parentThreadId ?? null,
          parentRow?.root_thread_id ?? target.parentThreadId ?? null,
          now,
          now,
        );
      } else if (existingRow.prewarmed_only === 1) {
        this.ctx.storage.sql.exec(
          `UPDATE thread_registry SET prewarmed_only = 0, updated_at = ? WHERE thread_id = ?`,
          now,
          target.threadId,
        );
        await threadComputeStub(this.env, sandboxId)
          .claimForThread()
          .catch(() => {});
      }

      if (!target.coLocateSandboxId) {
        try {
          await this.ensureThreadSandboxReady({
            orgId: client.orgId,
            userId: client.userId,
            threadId: target.threadId,
            projectId: target.projectId ?? existingRow?.project_id ?? null,
            sandboxId,
            brokerOrigin: client.brokerOrigin,
            prewarmedOnly: false,
            forkSnapshot,
          });
        } catch (err) {
          if (!existingRow) {
            this.ctx.storage.sql.exec(
              `DELETE FROM thread_registry WHERE thread_id = ?`,
              target.threadId,
            );
            this.purgeSandboxIfUnused(sandboxId);
          }
          throw err;
        }
      }
    } else if (!existingRow) {
      await this.ensureThreadSandboxReady({
        orgId: client.orgId,
        userId: client.userId,
        threadId: target.threadId,
        projectId: target.projectId,
        sandboxId,
        brokerOrigin: client.brokerOrigin,
        prewarmedOnly: false,
      });
    } else {
      const inflight = this.readyPromises.get(sandboxId);
      if (inflight) {
        await inflight;
      }
    }

    if (
      !target.isThreadCreate &&
      (tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand ||
        tag === WS_METHODS.terminalWrite ||
        tag === WS_METHODS.projectsWriteFile ||
        tag.startsWith("git.") ||
        tag.startsWith("vcs."))
    ) {
      if (this.forkSnapshotValid.delete(sandboxId)) {
        this.ctx.waitUntil(
          threadComputeStub(this.env, sandboxId)
            .invalidateForkSnapshot()
            .catch(() => {}),
        );
      }
    }

    if (
      tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand &&
      extractStringField(payload, "type") === "thread.delete" &&
      !(
        payload &&
        typeof payload === "object" &&
        (payload as Record<string, unknown>).onlyIfUnused === true
      )
    ) {
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `UPDATE thread_registry SET deleted_at = ?, updated_at = ? WHERE thread_id = ?`,
        now,
        now,
        target.threadId,
      );
      const sequence = this.bumpShellSeq();
      this.broadcastShellItem({
        kind: "thread.removed",
        sequence,
        location: "active",
        threadId: target.threadId,
      });
      this.ctx.waitUntil(
        this.handleSharedThreadDeleted(client.orgId, client.userId, target.threadId).catch(
          () => {},
        ),
      );
    }

    let effectivePayload = payload;
    if (tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
      const cmdType =
        payload && typeof payload === "object"
          ? extractStringField(payload as Record<string, unknown>, "type")
          : null;
      if (cmdType === "message.dispatch" || cmdType === "queued-run.edit") {
        const isSharedThread = await this.isThreadSharedByOwner(
          client.orgId,
          client.userId,
          target.threadId,
        );
        effectivePayload = prepareMultiplayerDispatchCommand({
          payload,
          foreignScope: null,
          ownerAuthor: {
            userId: client.userId,
            displayName: client.displayName,
            avatarUrl: client.avatarUrl,
          },
          isSharedThread,
        });
      }
    }

    const upstreamCtx = {
      orgId: client.orgId,
      userId: client.userId,
      brokerOrigin: client.brokerOrigin,
      threadId: target.threadId,
    };
    let upstream = this.getOpenUpstream(sandboxId);
    if (!upstream) {
      upstream = await this.getOrOpenUpstream(sandboxId, upstreamCtx);
      await upstream.ready;
    }

    // Materialize R2-backed attachments AFTER upstream.ready so sleeping VMs are guaranteed awake.
    if (
      tag === ORCHESTRATION_V2_WS_METHODS.launchThread ||
      tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand
    ) {
      await this.materializePayloadAttachments(sandboxId, target.threadId, effectivePayload);
    }

    const sendToUpstream = (conn: UpstreamConnection) => {
      const upstreamId = this.nextUpstreamReqId++;
      conn.upstreamToClient.set(upstreamId, {
        client,
        clientReqId: id,
        tag,
        threadId: target.threadId,
      });
      client.clientToUpstream.set(id, { sandboxId, upstreamId, conn });
      this.touchSandboxHeartbeat(sandboxId);
      sendUpstreamJsonFrame(conn.ws, {
        ...frame,
        payload: effectivePayload,
        id: upstreamId,
      });
    };

    try {
      sendToUpstream(upstream);
    } catch {
      this.upstreams.delete(sandboxId);
      upstream = await this.getOrOpenUpstream(sandboxId, upstreamCtx);
      await upstream.ready;
      sendToUpstream(upstream);
    }
  }

  // ── HTTP & WebSocket Entrypoint ───────────────────────────────────────────

  private attachWebSocketClient(client: ClientConnection, serverWs: WebSocket): void {
    this.clients.add(client);
    this.recordActivity({
      level: "info",
      event: client.foreignScope ? "dockyard.hub.foreign_ws.open" : "dockyard.hub.ws.open",
      ok: true,
      orgId: client.orgId,
      userId: client.foreignScope ? client.foreignScope.principalUserId : client.userId,
      sessionId: client.sessionId,
      threadId: client.foreignScope?.threadId ?? null,
      detail: {
        activeClients: this.clients.size,
        frameParts: client.frameParts,
        paired: Boolean(client.overrideEnvironmentId),
        ...(client.foreignScope ? { foreignRole: client.foreignScope.role } : {}),
      },
    });
    if (!client.foreignScope && client.overrideEnvironmentId && client.sessionId) {
      this.ctx.waitUntil(
        orgStub(this.env, client.orgId)
          .touchPairedSession(client.sessionId)
          .then(() => this.notifyAuthAccessChanged())
          .catch(() => {}),
      );
    }

    serverWs.addEventListener("message", (evt) => {
      if (typeof evt.data !== "string") return;
      let raw = evt.data;
      if (raw.startsWith(PART_PREFIX)) {
        if (!client.frameParts) {
          try {
            serverWs.close(1002, "Unexpected framed part");
          } catch {}
          return;
        }
        const chunk = raw.slice(PART_PREFIX.length);
        if (client.pendingPart.length + chunk.length > MAX_PENDING_PART_BYTES) {
          client.pendingPart = "";
          try {
            serverWs.close(1009, "Frame too large");
          } catch {}
          return;
        }
        client.pendingPart += chunk;
        serverWs.send('{"_tag":"Pong"}');
        return;
      }
      if (client.pendingPart.length > 0) {
        if (client.pendingPart.length + raw.length > MAX_PENDING_PART_BYTES) {
          client.pendingPart = "";
          try {
            serverWs.close(1009, "Frame too large");
          } catch {}
          return;
        }
        raw = client.pendingPart + raw;
        client.pendingPart = "";
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      const mTag = msg._tag;
      if (mTag === "Ping") {
        serverWs.send('{"_tag":"Pong"}');
        return;
      }
      if (mTag === "Eof") {
        return;
      }
      if (mTag === "Ack") {
        const reqId = msg.requestId as string | number;
        const mapped = client.clientToUpstream.get(reqId);
        if (mapped && !mapped.conn.closed && mapped.conn.ws.readyState === 1) {
          mapped.conn.ws.send(JSON.stringify({ _tag: "Ack", requestId: mapped.upstreamId }));
        }
        return;
      }
      if (mTag === "Interrupt") {
        const reqId = msg.requestId as string | number;
        client.shellSubReqIds.delete(reqId);
        client.configSubReqIds.delete(reqId);
        client.scheduledTaskSubReqIds.delete(reqId);
        client.authAccessSubReqIds.delete(reqId);
        const removedPreview = client.previewSubReqIds.delete(reqId);
        if (removedPreview) {
          this.releaseUnusedUpstreamPreviewSubscriptions();
        }
        const mapped = client.clientToUpstream.get(reqId);
        if (mapped) {
          client.clientToUpstream.delete(reqId);
          mapped.conn.upstreamToClient.delete(mapped.upstreamId);
          if (!mapped.conn.closed && mapped.conn.ws.readyState === 1) {
            mapped.conn.ws.send(
              JSON.stringify({ _tag: "Interrupt", requestId: mapped.upstreamId }),
            );
          }
          this.pruneUnusedUpstreams();
        }
        return;
      }
      if (mTag === "Request") {
        const reqFrame = msg as unknown as RpcRequestFrame;
        const rpcStartedAt = performance.now();
        this.handleClientRpcRequest(client, reqFrame)
          .then(() => {
            const durationMs = performance.now() - rpcStartedAt;
            const handledErr = client.failedReqErrors?.get(reqFrame.id);
            client.failedReqErrors?.delete(reqFrame.id);
            if (handledErr !== undefined) {
              const summary = summarizeRpcForLog(reqFrame.tag, reqFrame.payload);
              const resolvedThreadId = summary.threadId ?? client.activeThreadId;
              const resolvedProjectId = summary.projectId ?? client.activeProjectId;
              this.recordActivity({
                level: "error",
                event: "dockyard.hub.rpc.error",
                ok: false,
                orgId: client.orgId,
                userId: client.foreignScope ? client.foreignScope.principalUserId : client.userId,
                sessionId: client.sessionId,
                threadId: resolvedThreadId,
                projectId: resolvedProjectId,
                rpcMethod: reqFrame.tag,
                commandType: summary.commandType,
                durationMs,
                error: handledErr,
                detail: summary.detail,
              });
            } else {
              const commandType =
                reqFrame.tag === "orchestration.dispatchCommand" &&
                reqFrame.payload &&
                typeof reqFrame.payload === "object"
                  ? extractStringField(reqFrame.payload as Record<string, unknown>, "type")
                  : null;
              if (shouldLogRpcSuccess(reqFrame.tag, commandType) || durationMs >= 1500) {
                const summary = summarizeRpcForLog(reqFrame.tag, reqFrame.payload);
                const resolvedThreadId = summary.threadId ?? client.activeThreadId;
                const resolvedProjectId = summary.projectId ?? client.activeProjectId;
                this.recordActivity({
                  level: "info",
                  event: "dockyard.hub.rpc",
                  ok: true,
                  orgId: client.orgId,
                  userId: client.foreignScope ? client.foreignScope.principalUserId : client.userId,
                  sessionId: client.sessionId,
                  threadId: resolvedThreadId,
                  projectId: resolvedProjectId,
                  rpcMethod: reqFrame.tag,
                  commandType: summary.commandType,
                  durationMs,
                  detail: summary.detail,
                });
              }
            }
          })
          .catch((err) => {
            client.failedReqErrors?.delete(reqFrame.id);
            const message = err instanceof Error ? err.message : String(err);
            const durationMs = performance.now() - rpcStartedAt;
            const summary = summarizeRpcForLog(reqFrame.tag, reqFrame.payload);
            const resolvedThreadId = summary.threadId ?? client.activeThreadId;
            const resolvedProjectId = summary.projectId ?? client.activeProjectId;
            this.recordActivity({
              level: "error",
              event: "dockyard.hub.rpc.error",
              ok: false,
              orgId: client.orgId,
              userId: client.foreignScope ? client.foreignScope.principalUserId : client.userId,
              sessionId: client.sessionId,
              threadId: resolvedThreadId,
              projectId: resolvedProjectId,
              rpcMethod: reqFrame.tag,
              commandType: summary.commandType,
              durationMs,
              error: message,
              detail: summary.detail,
            });
            sendRpcFailure(client, reqFrame.id, message);
          });
      }
    });

    const cleanupClient = () => {
      const wasPresent = this.clients.delete(client);
      if (wasPresent) {
        this.recordActivity({
          level: "info",
          event: client.foreignScope ? "dockyard.hub.foreign_ws.close" : "dockyard.hub.ws.close",
          ok: true,
          orgId: client.orgId,
          userId: client.foreignScope ? client.foreignScope.principalUserId : client.userId,
          sessionId: client.sessionId,
          threadId: client.activeThreadId,
          projectId: client.activeProjectId,
          detail: { activeClients: this.clients.size },
        });
      }
      const hadPreview = client.previewSubReqIds.size > 0;
      client.previewSubReqIds.clear();
      client.authAccessSubReqIds.clear();
      if (hadPreview) {
        this.releaseUnusedUpstreamPreviewSubscriptions();
      }
      if (!client.foreignScope && client.overrideEnvironmentId && client.sessionId) {
        this.ctx.waitUntil(this.notifyAuthAccessChanged().catch(() => {}));
      }
      for (const [, mapped] of client.clientToUpstream) {
        mapped.conn.upstreamToClient.delete(mapped.upstreamId);
        if (!mapped.conn.closed && mapped.conn.ws.readyState === 1) {
          mapped.conn.ws.send(JSON.stringify({ _tag: "Interrupt", requestId: mapped.upstreamId }));
        }
      }
      client.clientToUpstream.clear();
      client.activeForeignUpstreamKey = null;
      this.pruneUnusedUpstreams();
    };
    serverWs.addEventListener("close", cleanupClient);
    serverWs.addEventListener("error", cleanupClient);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Scoped DO-to-DO foreign shared-thread attachment (verified authoritatively against OrgDO)
    if (
      url.pathname === "/_internal/foreign-ws" &&
      request.headers.get("upgrade")?.toLowerCase() === "websocket"
    ) {
      const orgId = request.headers.get("x-dockyard-org-id")?.trim() ?? "";
      const ownerUserId = request.headers.get("x-dockyard-owner-user-id")?.trim() ?? "";
      const principalUserId =
        request.headers.get("x-dockyard-foreign-principal-user-id")?.trim() ?? "";
      const threadId = request.headers.get("x-dockyard-foreign-thread-id")?.trim() ?? "";
      const internalAuth = request.headers.get("x-dockyard-internal-auth")?.trim() ?? "";
      const reqBrokerOrigin =
        request.headers.get("x-dockyard-broker-origin") ?? resolveContainerBrokerOrigin(url.origin);

      if (!orgId || !ownerUserId || !principalUserId || !threadId) {
        return Response.json({ error: "Missing foreign attachment headers." }, { status: 400 });
      }
      const tokenValid = await verifyForeignAttachToken(this.env.SESSION_SECRET, internalAuth, {
        orgId,
        ownerUserId,
        principalUserId,
        threadId,
      });
      if (!tokenValid) {
        return Response.json({ error: "Forbidden: invalid internal auth token." }, { status: 403 });
      }

      const meta = this.readMeta();
      if (
        (meta.owner_org_id && meta.owner_org_id !== orgId) ||
        (meta.owner_user_id && meta.owner_user_id !== ownerUserId)
      ) {
        return Response.json({ error: "Forbidden: hub owner mismatch." }, { status: 403 });
      }

      const org = orgStub(this.env, orgId);
      const [access, principalMember] = await Promise.all([
        org.getThreadAccess(threadId, principalUserId).catch(() => null),
        org.getMember(principalUserId).catch(() => null),
      ]);
      if (
        !access ||
        (access.role !== "view" && access.role !== "collaborate") ||
        access.ownerUserId !== ownerUserId
      ) {
        return Response.json({ error: "Forbidden: no access to shared thread." }, { status: 403 });
      }

      const row = this.getThreadRow(threadId);
      if (!row || row.deleted_at !== null) {
        return Response.json({ error: "Shared thread not found." }, { status: 404 });
      }

      const displayName = formatOrgMemberLabel({
        userId: principalUserId,
        displayName: principalMember?.displayName,
        githubLogin: principalMember?.githubLogin,
      });
      const avatarUrl = principalMember?.avatarUrl ?? null;

      this.sharedThreadIds.add(threadId);
      const pair = new WebSocketPair();
      const [clientWs, serverWs] = Object.values(pair) as [WebSocket, WebSocket];
      serverWs.accept();

      const foreignClient: ClientConnection = {
        ws: serverWs,
        sessionId: `foreign:${principalUserId}:${threadId}`,
        orgId,
        userId: ownerUserId,
        orgName: "",
        brokerOrigin: meta.broker_origin || reqBrokerOrigin,
        overrideEnvironmentId: null,
        displayName,
        githubLogin: "",
        avatarUrl,
        roles: [],
        permissions: [],
        foreignScope: {
          principalUserId,
          displayName,
          avatarUrl,
          threadId,
          role: access.role,
        },
        frameParts: url.searchParams.get("frameParts") === "1",
        pendingPart: "",
        activeThreadId: threadId,
        activeProjectId: row.project_id,
        activeForeignUpstreamKey: null,
        shellSubReqIds: new Set(),
        configSubReqIds: new Set(),
        scheduledTaskSubReqIds: new Set(),
        previewSubReqIds: new Set(),
        authAccessSubReqIds: new Set(),
        failedReqErrors: new Map(),
        clientToUpstream: new Map(),
      };
      this.attachWebSocketClient(foreignClient, serverWs);
      return new Response(null, { status: 101, webSocket: clientWs });
    }

    const orgId = request.headers.get("x-dockyard-org-id") ?? "";
    const userId = request.headers.get("x-dockyard-user-id") ?? "";
    const orgName = request.headers.get("x-dockyard-org-name") ?? "";
    const sessionId = request.headers.get("x-dockyard-session-id") ?? "";
    const sessionJson = request.headers.get("x-dockyard-session-json");
    const overrideEnvironmentId =
      request.headers.get("x-dockyard-override-environment-id")?.trim() || null;
    const brokerOrigin =
      request.headers.get("x-dockyard-broker-origin") ?? resolveContainerBrokerOrigin(url.origin);
    this.rememberHubOwner(orgId, userId, brokerOrigin);

    if (url.pathname === "/.well-known/t3/environment" && request.method === "GET") {
      return Response.json(this.buildEnvironmentDescriptor(orgName, overrideEnvironmentId), {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "Server-Timing": "hub_env;dur=1",
        },
      });
    }

    if (url.pathname === "/api/auth/session" && request.method === "GET") {
      const session = sessionJson ? (JSON.parse(sessionJson) as CloudSession) : null;
      return Response.json(encodeSessionState(buildAuthSessionState(session)), {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "Server-Timing": "hub_auth;dur=1",
        },
      });
    }

    if (url.pathname === "/api/orchestration/shell" && request.method === "GET") {
      const start = performance.now();
      const snapshot = await this.buildShellSnapshot(orgId, userId);
      const dur = Math.round(performance.now() - start);
      return Response.json(snapshot, {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "Server-Timing": `hub_shell;dur=${dur}`,
        },
      });
    }

    if (
      (url.pathname === "/ws" || url.pathname.startsWith("/ws/")) &&
      request.headers.get("upgrade")?.toLowerCase() === "websocket"
    ) {
      let parsedSession: CloudSession | null = null;
      if (sessionJson) {
        try {
          parsedSession = JSON.parse(sessionJson) as CloudSession;
        } catch {
          parsedSession = null;
        }
      }
      const memberProfile =
        orgId && userId
          ? await orgStub(this.env, orgId)
              .getMember(userId)
              .catch(() => null)
          : null;
      const githubLogin = memberProfile?.githubLogin || parsedSession?.githubLogin || "";
      const displayName = formatOrgMemberLabel({
        userId,
        displayName: memberProfile?.displayName,
        fallbackDisplayName: parsedSession?.displayName,
        githubLogin,
      });
      const avatarUrl = memberProfile?.avatarUrl ?? parsedSession?.avatarUrl ?? null;

      const pair = new WebSocketPair();
      const [clientWs, serverWs] = Object.values(pair) as [WebSocket, WebSocket];
      serverWs.accept();

      const client: ClientConnection = {
        ws: serverWs,
        sessionId,
        orgId,
        userId,
        orgName,
        brokerOrigin,
        overrideEnvironmentId,
        displayName,
        githubLogin,
        avatarUrl,
        roles: parsedSession?.roles ?? [],
        permissions: parsedSession?.permissions ?? [],
        foreignScope: null,
        frameParts: url.searchParams.get("frameParts") === "1",
        pendingPart: "",
        activeThreadId: null,
        activeProjectId: null,
        activeForeignUpstreamKey: null,
        shellSubReqIds: new Set(),
        configSubReqIds: new Set(),
        scheduledTaskSubReqIds: new Set(),
        previewSubReqIds: new Set(),
        authAccessSubReqIds: new Set(),
        failedReqErrors: new Map(),
        clientToUpstream: new Map(),
      };
      this.attachWebSocketClient(client, serverWs);
      return new Response(null, { status: 101, webSocket: clientWs });
    }

    return Response.json({ error: "Not handled by WorkspaceHubDO" }, { status: 404 });
  }

  async exportHubSnapshot(): Promise<{
    readonly meta: {
      readonly shellSeq: number;
      readonly cachedSettingsJson: string | null;
      readonly keybindingsJson: string | null;
    };
    readonly threads: Array<ThreadRegistryRow>;
    readonly distributedTasks: Array<{
      readonly child_thread_id: string;
      readonly parent_thread_id: string;
      readonly parent_run_id: string | null;
      readonly task_id: string | null;
      readonly child_run_id: string | null;
      readonly status: string;
      readonly summary: string | null;
      readonly executed_model: string | null;
      readonly settled_delivered: number;
      readonly client_request_id: string | null;
      readonly created_at: number;
      readonly updated_at: number;
    }>;
    readonly attachments: Array<HubAttachmentRow>;
    readonly scheduledTasks: Array<ScheduledTaskRow>;
    readonly orbMessages: Array<{
      readonly id: string;
      readonly role: string;
      readonly text: string;
      readonly tool_name: string | null;
      readonly tool_summary: string | null;
      readonly tool_status: string | null;
      readonly created_at: number;
      readonly provider: string | null;
    }>;
    readonly orbIssues: Array<{
      readonly id: string;
      readonly title: string;
      readonly description: string;
      readonly category: string;
      readonly severity: string;
      readonly context: string | null;
      readonly created_at: string;
    }>;
  }> {
    const meta = this.readMeta();
    const threads = this.ctx.storage.sql
      .exec<ThreadRegistryRow>("SELECT * FROM thread_registry")
      .toArray();
    const distributedTasks = this.ctx.storage.sql
      .exec<{
        child_thread_id: string;
        parent_thread_id: string;
        parent_run_id: string | null;
        task_id: string | null;
        child_run_id: string | null;
        status: string;
        summary: string | null;
        executed_model: string | null;
        settled_delivered: number;
        client_request_id: string | null;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT child_thread_id, parent_thread_id, parent_run_id, task_id, child_run_id, status,
                summary, executed_model, settled_delivered, client_request_id, created_at, updated_at
         FROM distributed_tasks`,
      )
      .toArray();
    const attachments = this.ctx.storage.sql
      .exec<HubAttachmentRow>("SELECT * FROM hub_attachments")
      .toArray();
    const scheduledTasks = this.ctx.storage.sql
      .exec<ScheduledTaskRow>("SELECT * FROM scheduled_tasks")
      .toArray();
    const orbMessages = this.ctx.storage.sql
      .exec<{
        id: string;
        role: string;
        text: string;
        tool_name: string | null;
        tool_summary: string | null;
        tool_status: string | null;
        created_at: number;
        provider: string | null;
      }>(
        `SELECT id, role, text, tool_name, tool_summary, tool_status, created_at, provider
         FROM orb_conversation_messages ORDER BY seq ASC`,
      )
      .toArray();
    const orbIssues = this.ctx.storage.sql
      .exec<{
        id: string;
        title: string;
        description: string;
        category: string;
        severity: string;
        context: string | null;
        created_at: string;
      }>(
        `SELECT id, title, description, category, severity, context, created_at
         FROM orb_system_issues`,
      )
      .toArray();

    return {
      meta: {
        shellSeq: meta.shell_seq,
        cachedSettingsJson: meta.cached_settings_json,
        keybindingsJson: meta.keybindings_json,
      },
      threads,
      distributedTasks,
      attachments,
      scheduledTasks,
      orbMessages,
      orbIssues,
    };
  }

  async importHubSnapshot(input: {
    readonly meta: {
      readonly shellSeq: number;
      readonly cachedSettingsJson: string | null;
      readonly keybindingsJson: string | null;
    };
    readonly threads: ReadonlyArray<ThreadRegistryRow>;
    readonly distributedTasks: ReadonlyArray<{
      readonly child_thread_id: string;
      readonly parent_thread_id: string;
      readonly parent_run_id: string | null;
      readonly task_id: string | null;
      readonly child_run_id: string | null;
      readonly status: string;
      readonly summary: string | null;
      readonly executed_model: string | null;
      readonly settled_delivered: number;
      readonly client_request_id: string | null;
      readonly created_at: number;
      readonly updated_at: number;
    }>;
    readonly attachments: ReadonlyArray<HubAttachmentRow>;
    readonly scheduledTasks: ReadonlyArray<ScheduledTaskRow>;
    readonly orbMessages: ReadonlyArray<{
      readonly id: string;
      readonly role: string;
      readonly text: string;
      readonly tool_name: string | null;
      readonly tool_summary: string | null;
      readonly tool_status: string | null;
      readonly created_at: number;
      readonly provider: string | null;
    }>;
    readonly orbIssues: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly description: string;
      readonly category: string;
      readonly severity: string;
      readonly context: string | null;
      readonly created_at: string;
    }>;
  }): Promise<{
    readonly threadsImported: number;
    readonly attachmentsImported: number;
    readonly scheduledTasksImported: number;
    readonly orbMessagesImported: number;
  }> {
    const meta = this.readMeta();
    const nextSeq = Math.max(meta.shell_seq, input.meta.shellSeq) + 1;
    this.ctx.storage.sql.exec(
      `UPDATE hub_meta
       SET shell_seq = ?,
           cached_settings_json = COALESCE(cached_settings_json, ?),
           keybindings_json = COALESCE(keybindings_json, ?),
           cached_server_config_json = NULL,
           cached_server_config_version = NULL,
           updated_at = ?
       WHERE id = 'primary'`,
      nextSeq,
      input.meta.cachedSettingsJson,
      input.meta.keybindingsJson,
      Date.now(),
    );

    let threadsImported = 0;
    for (const t of input.threads) {
      const exists = this.ctx.storage.sql
        .exec<{ thread_id: string }>(
          "SELECT thread_id FROM thread_registry WHERE thread_id = ? LIMIT 1",
          t.thread_id,
        )
        .toArray()[0];
      if (!exists) threadsImported += 1;
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO thread_registry (
           thread_id, project_id, sandbox_id, shell_json, parent_thread_id, root_thread_id,
           prewarmed_only, archived_at, search_text, usage_json, usage_tz, pending_org_ops_json,
           deleted_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        t.thread_id,
        t.project_id,
        t.sandbox_id,
        t.shell_json,
        t.parent_thread_id,
        t.root_thread_id,
        t.prewarmed_only,
        t.archived_at,
        t.search_text,
        t.usage_json,
        t.usage_tz,
        t.pending_org_ops_json,
        t.deleted_at,
        t.created_at,
        t.updated_at,
      );
    }

    for (const d of input.distributedTasks) {
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO distributed_tasks (
           child_thread_id, parent_thread_id, parent_run_id, task_id, child_run_id, status,
           summary, executed_model, settled_delivered, client_request_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        d.child_thread_id,
        d.parent_thread_id,
        d.parent_run_id,
        d.task_id,
        d.child_run_id,
        d.status,
        d.summary,
        d.executed_model,
        d.settled_delivered,
        d.client_request_id,
        d.created_at,
        d.updated_at,
      );
    }

    let attachmentsImported = 0;
    for (const a of input.attachments) {
      const exists = this.ctx.storage.sql
        .exec<{ attachment_id: string }>(
          "SELECT attachment_id FROM hub_attachments WHERE attachment_id = ? LIMIT 1",
          a.attachment_id,
        )
        .toArray()[0];
      if (!exists) attachmentsImported += 1;
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO hub_attachments (
           attachment_id, uuid, thread_id, r2_key, file_name, mime_type, size_bytes, ext, kind,
           created_at, uploaded_at, deleted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        a.attachment_id,
        a.uuid,
        a.thread_id,
        a.r2_key,
        a.file_name,
        a.mime_type,
        a.size_bytes,
        a.ext,
        a.kind,
        a.created_at,
        a.uploaded_at,
        a.deleted_at,
      );
    }

    let scheduledTasksImported = 0;
    for (const st of input.scheduledTasks) {
      const exists = this.ctx.storage.sql
        .exec<{ id: string }>("SELECT id FROM scheduled_tasks WHERE id = ? LIMIT 1", st.id)
        .toArray()[0];
      if (!exists) scheduledTasksImported += 1;
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO scheduled_tasks (id, task_json, enabled, next_run_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        st.id,
        st.task_json,
        st.enabled,
        st.next_run_at,
        st.updated_at,
      );
    }

    let orbMessagesImported = 0;
    for (const m of input.orbMessages) {
      const exists = this.ctx.storage.sql
        .exec<{ id: string }>("SELECT id FROM orb_conversation_messages WHERE id = ? LIMIT 1", m.id)
        .toArray()[0];
      if (!exists) orbMessagesImported += 1;
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO orb_conversation_messages (
           id, role, text, tool_name, tool_summary, tool_status, created_at, provider
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        m.id,
        m.role,
        m.text,
        m.tool_name,
        m.tool_summary,
        m.tool_status,
        m.created_at,
        m.provider,
      );
    }

    for (const iss of input.orbIssues) {
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO orb_system_issues (
           id, title, description, category, severity, context, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        iss.id,
        iss.title,
        iss.description,
        iss.category,
        iss.severity,
        iss.context,
        iss.created_at,
      );
    }

    await this.recomputeScheduledTaskAlarm();
    this.broadcastScheduledTasks();
    return {
      threadsImported,
      attachmentsImported,
      scheduledTasksImported,
      orbMessagesImported,
    };
  }
}
