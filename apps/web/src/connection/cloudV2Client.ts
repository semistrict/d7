/**
 * Client for Dockyard Cloud v2 (`ShellDO` + `ThreadDO` + `HostDO`) with automatic same-machine
 * loopback fast-path when running inside the thin Electron desktop shell.
 */
import type {
  HostId,
  HostRpcMethod,
  ShellProjectRecord,
  ShellThreadHeader,
} from "@t3tools/contracts/hostRunner";
import type { DesktopBridge } from "@t3tools/contracts/ipc";

export interface LocalHostRunnerFastPath {
  readonly hostId: string;
  readonly loopbackUrl: string;
  readonly loopbackToken: string;
}

export interface CloudV2ClientOptions {
  readonly cloudOrigin: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly resolveFastPath?: () => Promise<LocalHostRunnerFastPath | null>;
}

const LOOPBACK_ELIGIBLE_METHODS = new Set<HostRpcMethod>([
  "fs.list",
  "fs.read",
  "fs.write",
  "fs.search",
  "git.status",
  "git.diff",
  "git.branches",
  "git.worktreeCreate",
  "git.worktreeRemove",
  "git.checkpointCapture",
  "git.checkpointRestore",
  "host.discoverProviders",
]);

export class CloudV2Client {
  readonly #cloudOrigin: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #resolveFastPath: () => Promise<LocalHostRunnerFastPath | null>;

  constructor(options: CloudV2ClientOptions) {
    this.#cloudOrigin = options.cloudOrigin.replace(/\/+$/g, "");
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#resolveFastPath = options.resolveFastPath ?? (async () => null);
  }

  static fromDesktopBridge(options: {
    readonly cloudOrigin: string;
    readonly bridge?: Pick<DesktopBridge, "cloudShell"> | undefined;
    readonly fetchImpl?: typeof globalThis.fetch;
  }): CloudV2Client {
    const resolveBridge = () =>
      options.bridge ?? (typeof window !== "undefined" ? window.desktopBridge : undefined);
    return new CloudV2Client({
      cloudOrigin: options.cloudOrigin,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      resolveFastPath: async () => {
        const cloudShell = resolveBridge()?.cloudShell;
        if (!cloudShell) return null;
        const state = await cloudShell.getState();
        if (
          state.runner.status === "running" &&
          state.runner.hostId &&
          state.runner.loopbackUrl &&
          state.runner.loopbackToken
        ) {
          return {
            hostId: state.runner.hostId,
            loopbackUrl: state.runner.loopbackUrl,
            loopbackToken: state.runner.loopbackToken,
          };
        }
        return null;
      },
    });
  }

  async listShell(options?: {
    readonly query?: string;
    readonly hostId?: string;
    readonly projectId?: string;
    readonly includeArchived?: boolean;
  }): Promise<ReadonlyArray<ShellThreadHeader>> {
    const url = new URL("/api/dockyard/v2/shell/threads", this.#cloudOrigin);
    if (options?.query) url.searchParams.set("q", options.query);
    if (options?.hostId) url.searchParams.set("hostId", options.hostId);
    if (options?.projectId) url.searchParams.set("projectId", options.projectId);
    if (options?.includeArchived) url.searchParams.set("includeArchived", "true");
    const res = await this.#fetch(url.toString(), { credentials: "include" });
    if (!res.ok) throw new Error(`Shell list failed (${res.status})`);
    const body = (await res.json()) as { readonly threads: ReadonlyArray<ShellThreadHeader> };
    return body.threads;
  }

  async listProjects(options?: {
    readonly hostId?: string;
    readonly includeArchived?: boolean;
  }): Promise<ReadonlyArray<ShellProjectRecord>> {
    const url = new URL("/api/dockyard/v2/shell/projects", this.#cloudOrigin);
    if (options?.hostId) url.searchParams.set("hostId", options.hostId);
    if (options?.includeArchived) url.searchParams.set("includeArchived", "true");
    const res = await this.#fetch(url.toString(), { credentials: "include" });
    if (!res.ok) throw new Error(`Project list failed (${res.status})`);
    const body = (await res.json()) as { readonly projects: ReadonlyArray<ShellProjectRecord> };
    return body.projects;
  }

  async getMigrationStatus(): Promise<{
    readonly projects: number;
    readonly totalThreads: number;
    readonly nativeThreads: number;
    readonly pendingThreads: number;
    readonly migratedThreads: number;
  }> {
    const url = new URL("/api/dockyard/v2/migrate/status", this.#cloudOrigin);
    const res = await this.#fetch(url.toString(), { credentials: "include" });
    if (!res.ok) throw new Error(`Migration status failed (${res.status})`);
    return (await res.json()) as {
      readonly projects: number;
      readonly totalThreads: number;
      readonly nativeThreads: number;
      readonly pendingThreads: number;
      readonly migratedThreads: number;
    };
  }

  /**
   * Zero-touch desktop onboarding: when running inside the thin Electron shell and no Host Runner
   * has been enrolled yet, automatically enrolls this machine using the signed-in D7 session
   * cookie and hands the credentials to Electron so the Host Runner + automatic `statev2.sqlite`
   * background migration start with zero user CLI steps.
   */
  async ensureDesktopHostReady(options?: {
    readonly bridge?: Pick<DesktopBridge, "cloudShell"> | undefined;
    readonly label?: string;
    readonly defaultWorkspaces?: ReadonlyArray<string>;
  }): Promise<{
    readonly status: "not_desktop" | "already_configured" | "enrolled";
    readonly hostId: string | null;
  }> {
    const cloudShell =
      options?.bridge?.cloudShell ??
      (typeof window !== "undefined" ? window.desktopBridge?.cloudShell : undefined);
    if (!cloudShell) {
      return { status: "not_desktop", hostId: null };
    }
    const state = await cloudShell.getState();
    if (state.runner.hostId && state.runner.status !== "stopped") {
      return { status: "already_configured", hostId: state.runner.hostId };
    }
    const enrollUrl = new URL("/api/dockyard/v2/hosts/enroll", this.#cloudOrigin);
    const res = await this.#fetch(enrollUrl.toString(), {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(state.runner.hostId ? { hostId: state.runner.hostId } : {}),
        ...(options?.label ? { label: options.label } : {}),
      }),
    });
    if (!res.ok) {
      throw new Error(`Automatic host enrollment failed (${res.status})`);
    }
    const enrolled = (await res.json()) as {
      readonly hostId: string;
      readonly token: string;
    };
    const nextState = await cloudShell.configureHostRunner({
      hostId: enrolled.hostId,
      token: enrolled.token,
      workspaces: [...(options?.defaultWorkspaces ?? [])],
    });
    return {
      status: "enrolled",
      hostId: nextState.runner.hostId ?? enrolled.hostId,
    };
  }

  /**
   * Calls a local Host RPC (`fs.*`, `git.*`, `host.discoverProviders`), taking the zero-latency
   * `127.0.0.1` loopback fast-path when targeting the local machine inside the thin Electron shell,
   * and transparently routing through Cloud `HostDO` otherwise.
   */
  async callHostRpc<T = unknown>(
    hostId: HostId,
    method: HostRpcMethod,
    params: unknown,
  ): Promise<{ readonly via: "loopback" | "cloud"; readonly result: T }> {
    if (LOOPBACK_ELIGIBLE_METHODS.has(method)) {
      const fastPath = await this.#resolveFastPath().catch(() => null);
      if (fastPath && fastPath.hostId === hostId) {
        try {
          const loopbackRes = await this.#fetch(
            `${fastPath.loopbackUrl.replace(/\/+$/g, "")}/rpc`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${fastPath.loopbackToken}`,
              },
              body: JSON.stringify({ method, params }),
            },
          );
          if (loopbackRes.ok) {
            const payload = (await loopbackRes.json()) as
              | { readonly ok: true; readonly result: T }
              | { readonly ok: false; readonly error: string };
            if (payload.ok) {
              return { via: "loopback", result: payload.result };
            }
            throw new Error(payload.error);
          }
        } catch (error) {
          // Only fall back to Cloud on transport failure; surface explicit RPC errors.
          if (error instanceof Error && !(error instanceof TypeError)) {
            throw error;
          }
        }
      }
    }

    const url = new URL(
      `/api/dockyard/v2/hosts/${encodeURIComponent(hostId)}/rpc`,
      this.#cloudOrigin,
    );
    const res = await this.#fetch(url.toString(), {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    const payload = (await res.json()) as
      | { readonly ok: true; readonly result: T }
      | { readonly ok: false; readonly error: string };
    if (!res.ok || !payload.ok) {
      throw new Error(!payload.ok ? payload.error : `Host RPC failed (${res.status})`);
    }
    return { via: "cloud", result: payload.result };
  }
}

/**
 * Automatically enrolls and starts the local Host Runner (and its automatic background
 * `statev2.sqlite` migration) when the hosted Dockyard Cloud UI boots inside the thin Electron
 * desktop shell. Safe no-op in regular browsers or legacy desktop mode.
 */
export function startThinDesktopHostBootstrap(): () => void {
  if (typeof window === "undefined") return () => {};
  const isDockyardCloud =
    (window as { readonly __DOCKYARD_CLOUD__?: boolean }).__DOCKYARD_CLOUD__ === true;
  const cloudShell = window.desktopBridge?.cloudShell;
  if (!isDockyardCloud || !cloudShell) return () => {};

  let cancelled = false;
  void cloudShell
    .getState()
    .then(async (state) => {
      if (cancelled || !state.enabled) return;
      const client = CloudV2Client.fromDesktopBridge({ cloudOrigin: window.location.origin });
      await client.ensureDesktopHostReady();
    })
    .catch(() => undefined);

  return () => {
    cancelled = true;
  };
}
