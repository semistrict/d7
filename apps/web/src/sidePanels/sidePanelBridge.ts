import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  SidePanelBridgeCommand,
  SidePanelPluginKey,
  SidePanelWebMcpTool,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { sidePanelsEnvironment } from "../state/sidePanels";

export type SidePanelFrameInvoker = (
  requestId: string,
  tool: string,
  argumentsObj: Record<string, unknown>,
) => Promise<{ readonly ok: boolean; readonly result?: unknown; readonly error?: string }>;

interface MountedSidePanelHost {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly pluginKey: SidePanelPluginKey;
  readonly invoke: SidePanelFrameInvoker;
  tools: ReadonlyArray<SidePanelWebMcpTool>;
}

const CLIENT_ID = `web:${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

const mountedHosts = new Map<string, MountedSidePanelHost>();
const environmentSubscriptions = new Map<
  EnvironmentId,
  { readonly unsubscribe: () => void; refCount: number }
>();
const handledCommandIds = new Set<string>();

const hostKey = (environmentId: EnvironmentId, threadId: ThreadId, pluginKey: SidePanelPluginKey) =>
  `${environmentId}\u0000${threadId}\u0000${pluginKey}`;

function rememberCommand(requestId: string): boolean {
  if (handledCommandIds.has(requestId)) return false;
  handledCommandIds.add(requestId);
  if (handledCommandIds.size > 512) {
    const oldest = handledCommandIds.values().next().value;
    if (oldest !== undefined) handledCommandIds.delete(oldest);
  }
  return true;
}

function handleBridgeCommand(environmentId: EnvironmentId, command: SidePanelBridgeCommand): void {
  if (!rememberCommand(command.requestId)) return;

  if (command._tag === "open-panel") {
    useRightPanelStore
      .getState()
      .openSidePanel(
        scopeThreadRef(environmentId, command.threadId),
        { pluginKey: command.pluginKey, title: command.title },
        true,
      );
    return;
  }

  const host = mountedHosts.get(hostKey(environmentId, command.threadId, command.pluginKey));
  if (!host) {
    void runAtomCommand(
      appAtomRegistry,
      sidePanelsEnvironment.respondBridge,
      {
        environmentId,
        input: {
          clientId: CLIENT_ID,
          requestId: command.requestId,
          ok: false,
          // oxlint-disable-next-line t3code/no-untranslated-copy -- MCP tool error returned to the agent on the server
          error: "Side panel frame is not mounted in this browser tab.",
        },
      },
      { reportFailure: false },
    );
    return;
  }

  void host
    .invoke(command.requestId, command.tool, command.arguments)
    .then((outcome) =>
      runAtomCommand(
        appAtomRegistry,
        sidePanelsEnvironment.respondBridge,
        {
          environmentId,
          input: {
            clientId: CLIENT_ID,
            requestId: command.requestId,
            ok: outcome.ok,
            ...(outcome.ok
              ? { result: outcome.result }
              : // oxlint-disable-next-line t3code/no-untranslated-copy -- MCP tool error returned to the agent on the server
                { error: outcome.error ?? "Tool execution failed." }),
          },
        },
        { reportFailure: false },
      ),
    )
    .catch((error: unknown) =>
      runAtomCommand(
        appAtomRegistry,
        sidePanelsEnvironment.respondBridge,
        {
          environmentId,
          input: {
            clientId: CLIENT_ID,
            requestId: command.requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        { reportFailure: false },
      ),
    );
}

/** Keeps the server-push side panel bridge connected for `environmentId` while any consumer is mounted. */
export function retainSidePanelBridge(environmentId: EnvironmentId): () => void {
  const existing = environmentSubscriptions.get(environmentId);
  if (existing) {
    existing.refCount += 1;
    return () => releaseSidePanelBridge(environmentId);
  }

  const atom = sidePanelsEnvironment.connectBridge({
    environmentId,
    input: { clientId: CLIENT_ID },
  });
  const unsubscribe = appAtomRegistry.subscribe(
    atom,
    (result) => {
      if (AsyncResult.isSuccess(result)) {
        handleBridgeCommand(environmentId, result.value);
      }
    },
    { immediate: true },
  );
  environmentSubscriptions.set(environmentId, { unsubscribe, refCount: 1 });

  // Re-report any already-mounted panel hosts for this environment so server state catches up.
  for (const host of mountedHosts.values()) {
    if (host.environmentId !== environmentId) continue;
    reportMountedTools(host, true);
  }

  return () => releaseSidePanelBridge(environmentId);
}

function releaseSidePanelBridge(environmentId: EnvironmentId): void {
  const entry = environmentSubscriptions.get(environmentId);
  if (!entry) return;
  entry.refCount -= 1;
  if (entry.refCount <= 0) {
    entry.unsubscribe();
    environmentSubscriptions.delete(environmentId);
  }
}

function reportMountedTools(host: MountedSidePanelHost, open: boolean): void {
  void runAtomCommand(
    appAtomRegistry,
    sidePanelsEnvironment.reportTools,
    {
      environmentId: host.environmentId,
      input: {
        clientId: CLIENT_ID,
        threadId: host.threadId,
        pluginKey: host.pluginKey,
        open,
        tools: open ? [...host.tools] : [],
      },
    },
    { reportFailure: false },
  );
}

export function registerMountedSidePanelHost(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly pluginKey: SidePanelPluginKey;
  readonly invoke: SidePanelFrameInvoker;
}): {
  readonly updateTools: (tools: ReadonlyArray<SidePanelWebMcpTool>) => void;
  readonly unregister: () => void;
} {
  const key = hostKey(input.environmentId, input.threadId, input.pluginKey);
  const host: MountedSidePanelHost = {
    environmentId: input.environmentId,
    threadId: input.threadId,
    pluginKey: input.pluginKey,
    invoke: input.invoke,
    tools: [],
  };
  mountedHosts.set(key, host);
  const releaseBridge = retainSidePanelBridge(input.environmentId);
  reportMountedTools(host, true);

  return {
    updateTools: (tools) => {
      if (mountedHosts.get(key) !== host) return;
      host.tools = tools;
      reportMountedTools(host, true);
    },
    unregister: () => {
      if (mountedHosts.get(key) === host) {
        mountedHosts.delete(key);
        reportMountedTools(host, false);
      }
      releaseBridge();
    },
  };
}
