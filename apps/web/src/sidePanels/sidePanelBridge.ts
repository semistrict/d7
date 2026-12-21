import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  SidePanelBridgeCommand,
  SidePanelPluginKey,
  SidePanelWebMcpTool,
  ThreadId,
} from "@t3tools/contracts";

import { createServerRequestBridge, WEB_CLIENT_ID } from "../lib/serverRequestBridge";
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

const mountedHosts = new Map<string, MountedSidePanelHost>();

const hostKey = (environmentId: EnvironmentId, threadId: ThreadId, pluginKey: SidePanelPluginKey) =>
  `${environmentId}\u0000${threadId}\u0000${pluginKey}`;

function handleBridgeCommand(environmentId: EnvironmentId, command: SidePanelBridgeCommand): void {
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
          clientId: WEB_CLIENT_ID,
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
            clientId: WEB_CLIENT_ID,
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
            clientId: WEB_CLIENT_ID,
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
export const retainSidePanelBridge = createServerRequestBridge<SidePanelBridgeCommand>({
  requests: (environmentId) =>
    sidePanelsEnvironment.connectBridge({ environmentId, input: { clientId: WEB_CLIENT_ID } }),
  handle: handleBridgeCommand,
  // Re-report any already-mounted panel hosts for this environment so server state catches up.
  onConnect: (environmentId) => {
    for (const host of mountedHosts.values()) {
      if (host.environmentId === environmentId) reportMountedTools(host, true);
    }
  },
});

function reportMountedTools(host: MountedSidePanelHost, open: boolean): void {
  void runAtomCommand(
    appAtomRegistry,
    sidePanelsEnvironment.reportTools,
    {
      environmentId: host.environmentId,
      input: {
        clientId: WEB_CLIENT_ID,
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
