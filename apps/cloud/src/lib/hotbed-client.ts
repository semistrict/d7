import { isLiveSubagentShell, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import type { AppEnv } from "../env.ts";

export interface HotbedConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly project: string;
  readonly arch?: string;
  readonly vmCpus?: number;
  readonly vmMemoryBytes?: number;
}

export interface HotbedProjectInfo {
  readonly name: string;
  readonly repos?: ReadonlyArray<string>;
}

export interface HotbedRepoInfo {
  readonly id: string;
  readonly url: string;
  readonly branch?: string;
}

export interface ResolvedHotbedRepoProject {
  readonly projectName: string;
  readonly repoId: string;
  readonly repoDir: string;
}

export function canonicalHotbedRepo(repoFullName: string): string {
  return `github.com/${repoFullName.trim().replace(/^\/+|\/+$/g, "")}`;
}

export function parseGitHubRepoFromHotbed(raw: string): string | null {
  const trimmed = raw.trim().replace(/\.git$/i, "");
  const m =
    /^(?:https?:\/\/|ssh:\/\/git@|git@)?github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(
      trimmed,
    );
  return m?.[1] ?? null;
}

export function sanitizeHotbedSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "workspace";
}

export interface HotbedWorkspace {
  readonly id: string;
  readonly nodeId?: string;
  readonly node?: string;
  readonly project?: string;
  readonly state?: string;
  readonly reason?: string;
  readonly runtime?: string;
}

export interface HotbedCommand {
  readonly id: string;
  readonly workspaceId?: string;
  readonly nodeId?: string;
  readonly state?: string;
  readonly exitCode?: number;
  readonly reason?: string;
}

export interface HotbedWorkspaceSnapshot {
  readonly id: string;
  readonly name?: string;
  readonly project?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly nodeId?: string;
  readonly arch?: string;
  readonly runtime?: string;
  readonly createdAt?: string | number;
  readonly segmentsUploaded?: string | number;
  readonly extentsUploaded?: string | number;
  readonly bytesUploaded?: string | number;
}

interface QueryOutputResponse {
  readonly commandId?: string;
  readonly state?: string;
  readonly exitCode?: number;
  readonly waited?: string;
  readonly lines?: ReadonlyArray<{ readonly number?: string | number; readonly text?: string }>;
}

interface GetLogLinesResponse {
  readonly commandId?: string;
  readonly lines?: ReadonlyArray<string>;
  readonly cut?: boolean;
}

export class HotbedApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly procedure: string;

  constructor(procedure: string, status: number, code: string, message: string) {
    super(`Hotbed ${procedure} failed (${code || status}): ${message}`);
    this.name = "HotbedApiError";
    this.procedure = procedure;
    this.status = status;
    this.code = code;
  }
}

const PUT_FILE_CLIENT_CHUNK_BYTES = 2 * 1024 * 1024;
const WORKSPACE_READY_POLL_MS = 200;
const WORKSPACE_READY_TIMEOUT_MS = 120_000;
const TERMINAL_COMMAND_STATES = new Set([
  "COMMAND_STATE_SUCCEEDED",
  "COMMAND_STATE_FAILED",
  "COMMAND_STATE_CANCELLED",
]);
const LIVE_WORKSPACE_STATES = new Set([
  "WORKSPACE_STATE_PREPARING",
  "WORKSPACE_STATE_IDLE",
  "WORKSPACE_STATE_ACTIVE",
]);

function encodeBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolveHotbedConfig(
  env: Pick<
    AppEnv,
    | "HOTBED_URL"
    | "HOTBED_TOKEN"
    | "HOTBED_PROJECT"
    | "HOTBED_ARCH"
    | "HOTBED_VM_CPUS"
    | "HOTBED_VM_MEM_MB"
  >,
): HotbedConfig {
  const baseUrl = (env.HOTBED_URL ?? "").trim().replace(/\/+$/, "");
  const token = (env.HOTBED_TOKEN ?? "").trim();
  if (!baseUrl) {
    throw new Error("HOTBED_URL is required when SANDBOX_BACKEND=hotbed.");
  }
  if (!token) {
    throw new Error("HOTBED_TOKEN is required when SANDBOX_BACKEND=hotbed.");
  }
  const project = (env.HOTBED_PROJECT ?? "").trim() || "dockyard7";
  const arch = (env.HOTBED_ARCH ?? "").trim() || undefined;
  const vmCpus = parsePositiveInt(env.HOTBED_VM_CPUS);
  const vmMemMb = parsePositiveInt(env.HOTBED_VM_MEM_MB);
  return {
    baseUrl,
    token,
    project,
    ...(arch ? { arch } : {}),
    ...(vmCpus ? { vmCpus } : {}),
    ...(vmMemMb ? { vmMemoryBytes: vmMemMb * 1024 * 1024 } : {}),
  };
}

/**
 * Formats a Dockyard sandbox/DO ID (and optional Hotbed project) into a valid Hotbed session name
 * matching `/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/` and length <= 48.
 */
export function formatHotbedSessionId(sandboxId: string, project?: string | null): string {
  const normalizedProject = project?.trim() ?? "";
  const hashInput = normalizedProject ? `${sandboxId}:${normalizedProject}` : sandboxId;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < hashInput.length; i++) {
    const c = hashInput.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  const hash = `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
  const slug = sandboxId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
  return slug ? `dy7-${slug}-${hash}` : `dy7-${hash}`;
}

export function parseHotbedSnapshotKey(
  key: string | null | undefined,
): { readonly project: string; readonly arch: string } | null {
  if (!key || !key.startsWith("hotbed:")) return null;
  const parts = key.split(":");
  if (parts.length !== 3) return null;
  const project = parts[1]?.trim() ?? "";
  const arch = parts[2]?.trim() ?? "";
  if (!project || !arch) return null;
  return { project, arch };
}

export function parseHotbedSessionProjectMismatch(
  err: unknown,
): { readonly existingProject: string; readonly requestedProject: string } | null {
  if (!(err instanceof HotbedApiError)) return null;
  if (err.code !== "already_exists" && err.status !== 409) return null;
  const match = /works on project\s+([^\s,]+),?\s+not\s+([^\s,]+)/i.exec(err.message);
  if (!match?.[1] || !match[2]) return null;
  return { existingProject: match[1], requestedProject: match[2] };
}

export function isHotbedWorkspaceUnavailableError(err: unknown): boolean {
  if (!(err instanceof HotbedApiError)) return false;
  if (err.code === "unavailable" || err.status === 503) return true;
  if (
    err.procedure.startsWith("/hotbed.v1.WorkspaceService/") &&
    (err.code === "not_found" || err.status === 404)
  ) {
    return true;
  }
  return /\b(?:is offline|worker\b.*\boffline|workspace\b.*\b(?:not found|released|failed|gone|stopped))\b/i.test(
    err.message,
  );
}

export function isHotbedProxyUnavailableStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

export function formatEnvList(env?: Record<string, string>): Array<string> {
  if (!env) return [];
  const out: Array<string> = [];
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) {
      out.push(`${k}=${v}`);
    }
  }
  return out;
}

type ThreadActivity = Pick<
  OrchestrationV2ThreadShell,
  | "status"
  | "activityRunStatus"
  | "activeRunId"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "runningSubagentCount"
  | "settledOverride"
  | "archivedAt"
>;

export function canReleaseSandbox(
  threads: readonly ThreadActivity[],
  requireSettled: boolean,
): boolean {
  return threads.every(
    (thread) =>
      !thread.activeRunId &&
      !isLiveSubagentShell(thread) &&
      !thread.runningSubagentCount &&
      (!requireSettled || thread.archivedAt != null || thread.settledOverride === "settled"),
  );
}

export function isHotbedWorkspaceLive(ws: HotbedWorkspace | null | undefined): boolean {
  return Boolean(ws && ws.id && ws.state && LIVE_WORKSPACE_STATES.has(ws.state));
}

export function isNotFoundError(err: unknown): boolean {
  return err instanceof HotbedApiError && (err.code === "not_found" || err.status === 404);
}

const TRANSIENT_RPC_STATUSES = new Set([429, 502, 503, 504]);
const TRANSIENT_RPC_RE =
  /controller restarted|durable object reset|temporarily unavailable|connection reset|econnreset|etimedout|upstream connect error/i;

export function isTransientHotbedRpcError(
  err: unknown,
  mode: "all" | "transient-http" = "all",
): boolean {
  if (err instanceof HotbedApiError) {
    if (TRANSIENT_RPC_STATUSES.has(err.status) || err.code === "unavailable") {
      return true;
    }
    return TRANSIENT_RPC_RE.test(err.message);
  }
  if (mode === "transient-http") {
    return false;
  }
  if (err instanceof Error) {
    if (err.name === "AbortError" || err.name === "TimeoutError") return false;
    return err instanceof TypeError || TRANSIENT_RPC_RE.test(err.message);
  }
  return false;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const RPC_RETRY_DELAYS_MS = [250, 750] as const;

export class HotbedClient {
  readonly config: HotbedConfig;
  private readonly fetchImpl: FetchLike;

  constructor(config: HotbedConfig, fetchImpl: FetchLike = (input, init) => fetch(input, init)) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  private async rpc<TResp>(
    procedure: string,
    payload: Record<string, unknown>,
    options?: {
      readonly timeoutMs?: number;
      readonly retry?: "all" | "transient-http" | "none";
    },
  ): Promise<TResp> {
    const url = `${this.config.baseUrl}${procedure}`;
    const bodyText = JSON.stringify(payload);
    const retryMode = options?.retry ?? "all";
    const maxAttempts = retryMode === "none" ? 1 : RPC_RETRY_DELAYS_MS.length + 1;
    const overallDeadline = options?.timeoutMs ? Date.now() + options.timeoutMs : null;

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const remainingMs = overallDeadline ? overallDeadline - Date.now() : null;
      if (remainingMs !== null && remainingMs <= 0) {
        throw lastErr ?? new Error(`Hotbed ${procedure} timed out`);
      }
      const abort = remainingMs !== null ? new AbortController() : null;
      const timer =
        abort && remainingMs !== null
          ? setTimeout(() => abort.abort(new Error(`Hotbed ${procedure} timed out`)), remainingMs)
          : null;
      try {
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            Authorization: `Bearer ${this.config.token}`,
            "X-Hotbed-Host": "dockyard7",
          },
          body: bodyText,
          ...(abort ? { signal: abort.signal } : {}),
        });
        const text = await res.text();
        if (!res.ok) {
          let code = "";
          let message = text.trim() || `HTTP ${res.status}`;
          try {
            const parsed = JSON.parse(text) as { code?: string; message?: string };
            if (typeof parsed.code === "string") code = parsed.code;
            if (typeof parsed.message === "string" && parsed.message) message = parsed.message;
          } catch {
            // keep raw error body
          }
          throw new HotbedApiError(procedure, res.status, code, message);
        }
        if (!text.trim()) {
          return {} as TResp;
        }
        return JSON.parse(text) as TResp;
      } catch (err) {
        lastErr = err;
        const canRetry =
          retryMode !== "none" &&
          attempt + 1 < maxAttempts &&
          !abort?.signal.aborted &&
          isTransientHotbedRpcError(err, retryMode);
        if (!canRetry) {
          throw err;
        }
        const delayMs = RPC_RETRY_DELAYS_MS[attempt] ?? 750;
        if (overallDeadline && Date.now() + delayMs >= overallDeadline) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, delayMs));
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw lastErr ?? new Error(`Hotbed ${procedure} failed`);
  }

  async ensureProject(name = this.config.project): Promise<void> {
    await this.rpc("/hotbed.v1.ClusterService/AddProject", {
      name,
      repos: [],
    });
  }

  async listProjects(): Promise<ReadonlyArray<HotbedProjectInfo>> {
    const res = await this.rpc<{ readonly projects?: ReadonlyArray<HotbedProjectInfo> }>(
      "/hotbed.v1.ClusterService/ListProjects",
      {},
    );
    return res.projects ?? [];
  }

  async listRepos(): Promise<ReadonlyArray<HotbedRepoInfo>> {
    const res = await this.rpc<{ readonly repos?: ReadonlyArray<HotbedRepoInfo> }>(
      "/hotbed.v1.ClusterService/ListRepos",
      {},
    );
    return res.repos ?? [];
  }

  async putRepo(input: {
    readonly id: string;
    readonly url: string;
    readonly branch?: string;
    readonly project?: string;
  }): Promise<HotbedRepoInfo> {
    return this.rpc<HotbedRepoInfo>("/hotbed.v1.ClusterService/PutRepo", {
      repo: {
        id: input.id,
        url: input.url,
        ...(input.branch ? { branch: input.branch } : {}),
      },
      ...(input.project ? { project: input.project } : {}),
    });
  }

  /**
   * Resolves (or creates) the Hotbed project + registered repo for a GitHub repository
   * so Dockyard 7 threads reuse Hotbed's warm per-project bases and `/work/<repoId>` checkouts.
   */
  async ensureRepoProject(input: {
    readonly repoFullName: string;
    readonly defaultBranch?: string | null;
    readonly preferredName?: string | null;
  }): Promise<ResolvedHotbedRepoProject> {
    const normalized = input.repoFullName.trim().replace(/^\/+|\/+$/g, "");
    const canonical = canonicalHotbedRepo(normalized);
    const canonicalLower = canonical.toLowerCase();
    const repoUrl = `https://${canonical}.git`;
    const [owner = "", repoShort = ""] = normalized.split("/");

    const [projects, repos] = await Promise.all([this.listProjects(), this.listRepos()]);

    const matchedProject = projects.find((p) =>
      (p.repos ?? []).some((r) => {
        const parsed = parseGitHubRepoFromHotbed(r);
        return parsed ? `github.com/${parsed}`.toLowerCase() === canonicalLower : false;
      }),
    );

    let matchedRepo = repos.find((r) => {
      const parsed = parseGitHubRepoFromHotbed(r.url);
      return parsed ? `github.com/${parsed}`.toLowerCase() === canonicalLower : false;
    });

    const usedProjectNames = new Set(projects.map((p) => p.name.toLowerCase()));
    const baseName = sanitizeHotbedSlug(input.preferredName || repoShort || normalized);
    const fallbackName = sanitizeHotbedSlug(`${owner}-${repoShort}`);
    const targetProjectName =
      matchedProject?.name ?? (usedProjectNames.has(baseName) ? fallbackName : baseName);

    if (!matchedRepo) {
      const usedRepoIds = new Set(repos.map((r) => r.id.toLowerCase()));
      const baseRepoId = sanitizeHotbedSlug(repoShort || normalized);
      const repoId = usedRepoIds.has(baseRepoId) ? fallbackName : baseRepoId;
      matchedRepo = await this.putRepo({
        id: repoId,
        url: repoUrl,
        ...(input.defaultBranch ? { branch: input.defaultBranch } : {}),
        project: targetProjectName,
      });
    } else if (!matchedProject) {
      await this.rpc("/hotbed.v1.ClusterService/AddProject", {
        name: targetProjectName,
        repos: [canonical],
      });
    }

    const repoId = matchedRepo.id;
    return {
      projectName: targetProjectName,
      repoId,
      repoDir: `/work/${repoId}`,
    };
  }

  async startSession(input: {
    readonly id: string;
    readonly project?: string;
    readonly t3codeThreadId?: string | null;
  }): Promise<{ readonly id: string; readonly project: string }> {
    const project = input.project ?? this.config.project;
    const payload = {
      id: input.id,
      agent: "dockyard7",
      project,
      resume: true,
      ...(input.t3codeThreadId ? { t3codeThreadId: input.t3codeThreadId } : {}),
      omitMemories: true,
      omitSkills: true,
      omitAgents: true,
    };
    try {
      return await this.rpc("/hotbed.v1.SessionService/StartSession", payload);
    } catch (err) {
      if (isNotFoundError(err) && project === this.config.project) {
        await this.ensureProject(project);
        return await this.rpc("/hotbed.v1.SessionService/StartSession", payload);
      }
      throw err;
    }
  }

  async endSession(id: string): Promise<void> {
    try {
      await this.rpc("/hotbed.v1.SessionService/EndSession", { id }, { timeoutMs: 15_000 });
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
    }
  }

  async createWorkspace(input: {
    readonly sessionId: string;
    readonly fromSnapshot?: string | null;
    readonly arch?: string;
    readonly waitReadyTimeoutMs?: number;
  }): Promise<HotbedWorkspace> {
    const arch = input.arch ?? this.config.arch;
    const placement: Record<string, unknown> = {
      runtime: "vm",
      ...(arch ? { arch } : {}),
      ...(this.config.vmCpus ? { vmCpus: this.config.vmCpus } : {}),
      ...(this.config.vmMemoryBytes ? { vmMemoryBytes: String(this.config.vmMemoryBytes) } : {}),
    };
    let ws = await this.rpc<HotbedWorkspace>(
      "/hotbed.v1.WorkspaceService/CreateWorkspace",
      {
        sessionId: input.sessionId,
        runtime: "vm",
        noCapture: true,
        ...(input.fromSnapshot ? { fromSnapshot: input.fromSnapshot } : {}),
        placement,
      },
      { timeoutMs: 120_000, retry: "transient-http" },
    );

    const deadline = Date.now() + (input.waitReadyTimeoutMs ?? WORKSPACE_READY_TIMEOUT_MS);
    while (ws.state === "WORKSPACE_STATE_PREPARING" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, WORKSPACE_READY_POLL_MS));
      const latest = await this.getWorkspace(ws.id);
      if (!latest) {
        throw new Error(`Hotbed workspace ${ws.id} vanished while preparing.`);
      }
      ws = latest;
    }

    if (ws.state === "WORKSPACE_STATE_FAILED") {
      throw new Error(`Hotbed workspace ${ws.id} failed: ${ws.reason || "unknown reason"}`);
    }
    if (ws.state === "WORKSPACE_STATE_RELEASED") {
      throw new Error(`Hotbed workspace ${ws.id} was released before becoming ready.`);
    }
    if (ws.state === "WORKSPACE_STATE_PREPARING") {
      await this.releaseWorkspace(ws.id).catch(() => {});
      throw new Error(
        `Timed out waiting for Hotbed workspace ${ws.id} to finish preparing: ${ws.reason || "still preparing"}`,
      );
    }
    return ws;
  }

  async getWorkspace(id: string): Promise<HotbedWorkspace | null> {
    try {
      return await this.rpc<HotbedWorkspace>("/hotbed.v1.WorkspaceService/GetWorkspace", { id });
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  async releaseWorkspace(id: string): Promise<void> {
    try {
      await this.rpc("/hotbed.v1.WorkspaceService/ReleaseWorkspace", { id });
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
    }
  }

  async runCommand(input: {
    readonly workspaceId: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly kind?: "shell" | "server" | "build" | "test" | "check";
    readonly port?: number;
    readonly description?: string;
    readonly tty?: "TTY_MODE_DEFAULT" | "TTY_MODE_ON" | "TTY_MODE_OFF";
  }): Promise<HotbedCommand> {
    const args = input.cwd
      ? ["/bin/bash", "-c", 'cd "$1" && shift && exec "$@"', "_", input.cwd, ...input.args]
      : [...input.args];
    return this.rpc<HotbedCommand>(
      "/hotbed.v1.WorkspaceService/RunCommand",
      {
        workspaceId: input.workspaceId,
        args,
        env: formatEnvList(input.env),
        kind: input.kind ?? (input.port ? "server" : "shell"),
        ...(input.port ? { port: input.port } : {}),
        ...(input.description ? { description: input.description } : {}),
        tty: input.tty ?? "TTY_MODE_OFF",
        noCapture: true,
        ...(this.config.vmCpus ? { vmCpus: this.config.vmCpus } : {}),
        ...(this.config.vmMemoryBytes ? { vmMemoryBytes: String(this.config.vmMemoryBytes) } : {}),
      },
      { retry: "transient-http" },
    );
  }

  async stopCommand(id: string): Promise<void> {
    try {
      await this.rpc("/hotbed.v1.WorkspaceService/StopCommand", { id });
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
    }
  }

  async getCommand(id: string): Promise<HotbedCommand | null> {
    try {
      return await this.rpc<HotbedCommand>(
        "/hotbed.v1.WorkspaceService/GetCommand",
        { id },
        { timeoutMs: 8_000 },
      );
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  async queryCommandState(id: string): Promise<{
    readonly state: string | null;
    readonly exitCode: number | null;
    readonly reason: string | null;
  }> {
    try {
      const cmd = await this.getCommand(id);
      if (cmd) {
        return {
          state: cmd.state ?? null,
          exitCode: typeof cmd.exitCode === "number" ? cmd.exitCode : null,
          reason: typeof cmd.reason === "string" && cmd.reason.trim() ? cmd.reason.trim() : null,
        };
      }
      return { state: null, exitCode: null, reason: null };
    } catch {
      try {
        const res = await this.rpc<QueryOutputResponse>(
          "/hotbed.v1.WorkspaceService/QueryOutput",
          { id, wait: false, raw: true, maxLines: 1 },
          { timeoutMs: 8_000 },
        );
        return {
          state: res.state ?? null,
          exitCode: typeof res.exitCode === "number" ? res.exitCode : null,
          reason: null,
        };
      } catch {
        return { state: null, exitCode: null, reason: null };
      }
    }
  }

  async getCommandLogs(id: string, tail = 80): Promise<string> {
    try {
      const logs = await this.rpc<GetLogLinesResponse>(
        "/hotbed.v1.WorkspaceService/GetLogLines",
        { id, tail },
        { timeoutMs: 10_000 },
      );
      return (logs.lines ?? []).join("\n");
    } catch {
      return "";
    }
  }

  async execCommand(input: {
    readonly workspaceId: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly timeoutMs?: number;
    readonly description?: string;
  }): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
    const cmd = await this.runCommand({
      workspaceId: input.workspaceId,
      args: input.args,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.env ? { env: input.env } : {}),
      kind: "shell",
      tty: "TTY_MODE_OFF",
      ...(input.description ? { description: input.description } : {}),
    });

    const timeoutMs = input.timeoutMs ?? 60_000;
    const deadline = Date.now() + timeoutMs;
    let query: QueryOutputResponse | null = null;
    try {
      while (true) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new Error(`Hotbed command ${cmd.id} timed out after ${timeoutMs}ms`);
        }
        const sliceSec = Math.max(1, Math.min(25, Math.ceil(remainingMs / 1000)));
        query = await this.rpc<QueryOutputResponse>(
          "/hotbed.v1.WorkspaceService/QueryOutput",
          {
            id: cmd.id,
            wait: true,
            timeoutSeconds: sliceSec,
            raw: true,
            maxLines: 1,
          },
          { timeoutMs: (sliceSec + 10) * 1000 },
        );
        if (query.state && TERMINAL_COMMAND_STATES.has(query.state)) {
          break;
        }
      }
    } catch (err) {
      await this.stopCommand(cmd.id).catch(() => {});
      throw err;
    }

    let output = "";
    try {
      const logs = await this.rpc<GetLogLinesResponse>(
        "/hotbed.v1.WorkspaceService/GetLogLines",
        { id: cmd.id, tail: 5000 },
        { timeoutMs: 15_000 },
      );
      output = (logs.lines ?? []).join("\n");
    } catch {
      output = (query?.lines ?? []).map((l) => l.text ?? "").join("\n");
    }

    const exitCode =
      typeof query?.exitCode === "number"
        ? query.exitCode
        : query?.state === "COMMAND_STATE_SUCCEEDED"
          ? 0
          : 1;
    return {
      stdout: output,
      stderr: exitCode === 0 ? "" : output,
      exitCode,
    };
  }

  async putFile(input: {
    readonly workspaceId: string;
    readonly path: string;
    readonly data: string | Uint8Array;
    readonly mode?: number;
    readonly mkdirParents?: boolean;
  }): Promise<void> {
    const bytes =
      typeof input.data === "string" ? new TextEncoder().encode(input.data) : input.data;
    const mkdirParents = input.mkdirParents ?? true;

    if (bytes.byteLength <= PUT_FILE_CLIENT_CHUNK_BYTES) {
      await this.rpc("/hotbed.v1.WorkspaceService/PutFile", {
        workspaceId: input.workspaceId,
        path: input.path,
        data: encodeBase64(bytes),
        ...(input.mode ? { mode: input.mode } : {}),
        mkdirParents,
      });
      return;
    }

    for (let offset = 0; offset < bytes.byteLength; offset += PUT_FILE_CLIENT_CHUNK_BYTES) {
      const end = Math.min(offset + PUT_FILE_CLIENT_CHUNK_BYTES, bytes.byteLength);
      await this.rpc("/hotbed.v1.WorkspaceService/PutFile", {
        workspaceId: input.workspaceId,
        path: input.path,
        data: encodeBase64(bytes.subarray(offset, end)),
        ...(input.mode ? { mode: input.mode } : {}),
        mkdirParents: offset === 0 ? mkdirParents : false,
        append: offset > 0,
      });
    }
  }

  async deleteFile(input: {
    readonly workspaceId: string;
    readonly path: string;
    readonly recursive?: boolean;
    readonly force?: boolean;
  }): Promise<void> {
    await this.rpc("/hotbed.v1.WorkspaceService/DeleteFile", {
      workspaceId: input.workspaceId,
      path: input.path,
      recursive: input.recursive ?? false,
      force: input.force ?? true,
    });
  }

  async prepareSnapshot(workspaceId: string): Promise<void> {
    await this.rpc(
      "/hotbed.v1.WorkspaceService/PrepareSnapshot",
      { workspaceId },
      { timeoutMs: 60_000 },
    );
  }

  async snapshotWorkspace(input: {
    readonly workspaceId: string;
    readonly name?: string;
    readonly stopCommands?: boolean;
    readonly release?: boolean;
  }): Promise<HotbedWorkspaceSnapshot> {
    return this.rpc<HotbedWorkspaceSnapshot>(
      "/hotbed.v1.WorkspaceService/SnapshotWorkspace",
      {
        workspaceId: input.workspaceId,
        ...(input.name ? { name: input.name } : {}),
        stopCommands: input.stopCommands ?? false,
        release: input.release ?? false,
      },
      { timeoutMs: 120_000 },
    );
  }

  async deleteWorkspaceSnapshot(id: string): Promise<void> {
    try {
      await this.rpc("/hotbed.v1.WorkspaceService/DeleteWorkspaceSnapshot", { id });
    } catch (err) {
      if (isNotFoundError(err)) return;
      throw err;
    }
  }

  async fetchProxy(
    workspaceId: string,
    port: number,
    request: Request,
    signal?: AbortSignal | null,
  ): Promise<Response> {
    const srcUrl = new URL(request.url);
    const proxyPath = `/proxy/${encodeURIComponent(workspaceId)}/${port}${srcUrl.pathname}${srcUrl.search}`;
    const targetUrl = `${this.config.baseUrl}${proxyPath}`;
    const headers = new Headers(request.headers);
    headers.set("X-Hotbed-Authorization", `Bearer ${this.config.token}`);
    const isWs = headers.get("upgrade")?.toLowerCase() === "websocket";
    const hasBody =
      !isWs && request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
    const effectiveSignal = signal ?? request.signal ?? undefined;

    return this.fetchImpl(
      new Request(targetUrl, {
        method: request.method,
        headers,
        ...(hasBody ? { body: request.body } : {}),
      }),
      effectiveSignal ? { signal: effectiveSignal } : undefined,
    );
  }
}
