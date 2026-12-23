import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginSidePanel,
  SidePanelPlugin,
  SidePanelPluginInput,
  SidePanelStatus,
  SidePanelTool,
} from "@t3tools/contracts/sidePanel";
import * as Option from "effect/Option";
import { T, useGT, Var } from "gt-react";
import {
  BlocksIcon,
  CircleAlertIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ShieldAlertIcon,
  SquareIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import type { SidePanelFrame, SidePanelFrameEvents } from "~/sidePanels/sidePanelFrame";
import { useEnvironmentScope, usePreparedConnection } from "~/state/session";
import { sidePanelEnvironment, useSidePanelPlugins } from "~/state/sidePanels";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SidePanelChrome, SidePanelNotice } from "./SidePanelChrome";
import { SidePanelPageFrame } from "./SidePanelPageFrame";
import type { SidePanelViewProps } from "./SidePanelView";
import { useFailureText, useThreadSidePanel } from "./useThreadSidePanel";

const NO_TOOLS: ReadonlyArray<SidePanelTool> = [];

type PageState = Parameters<SidePanelFrameEvents["onState"]>[0];

/** The page of a process on the thread's machine, which everyone there shares. */
export function PluginSidePanelView({
  mode,
  threadRef,
  threadTitle,
  projectId,
  panel,
  canOperate,
  onRemoved,
  onClose,
}: SidePanelViewProps & {
  readonly projectId: ProjectId | null;
  readonly panel: PluginSidePanel;
}) {
  const gt = useGT();
  const failureText = useFailureText();
  const { environmentId, threadId } = threadRef;
  const canRun = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const { plugins, loaded, error: listError } = useSidePanelPlugins(environmentId, projectId);
  const plugin = plugins.find(({ id }) => id === panel.plugin);
  const startPlugin = useAtomCommand(sidePanelEnvironment.startPlugin, { reportFailure: false });
  const stopPlugin = useAtomCommand(sidePanelEnvironment.stopPlugin, { reportFailure: false });

  const [busy, setBusy] = useState(false);
  const [commandError, setCommandError] = useState<string | null>(null);
  const [page, setPage] = useState<{ readonly runId: string; readonly state: PageState } | null>(
    null,
  );
  const [tools, setTools] = useState(NO_TOOLS);
  const [reloads, setReloads] = useState(0);
  const frame = useRef<SidePanelFrame>(null);

  const runId = plugin?.process._tag === "running" ? plugin.process.runId : null;
  const status = ((): SidePanelStatus => {
    if (projectId === null) return "not-found";
    if (plugin === undefined) {
      return listError !== null ? "unreachable" : loaded ? "not-found" : "loading";
    }
    if (plugin.approval !== null) return "needs-approval";
    if (plugin.process._tag !== "running") {
      return commandError === null ? plugin.process._tag : "failed";
    }
    // Until the new run's page speaks, the state is still the last run's.
    return page?.runId === plugin.process.runId ? page.state : "loading";
  })();
  const offeredTools = status === "ready" ? tools : NO_TOOLS;
  const { onRemove, suggestPrompt } = useThreadSidePanel({
    threadRef,
    panel,
    canOperate,
    status,
    tools: offeredTools,
    frame,
    removedDescription: gt`It is still installed in this project.`,
    onRemoved,
  });

  const run = async (command: (input: SidePanelPluginInput) => ReturnType<typeof startPlugin>) => {
    if (projectId === null) return;
    setBusy(true);
    setCommandError(null);
    const result = await command({ projectId, plugin: panel.plugin });
    if (result._tag === "Failure") {
      setCommandError(failureText(result) ?? gt`Check the connection and try again.`);
    }
    setBusy(false);
  };
  const start = (options: { readonly approve?: string; readonly restart?: boolean } = {}) =>
    void run((input) => startPlugin({ environmentId, input: { ...input, ...options } }));
  const stop = () => void run((input) => stopPlugin({ environmentId, input }));

  // Set until it runs, so a command that cannot start is not tried again and again.
  const tried = useRef(false);
  const startOnce = useEffectEvent(() => {
    if (tried.current) return;
    tried.current = true;
    start();
  });
  const startsItself =
    canOperate &&
    canRun &&
    plugin?.approval === null &&
    plugin.process._tag === "stopped" &&
    !plugin.process.byUser;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a trusted panel's process on the server starts with the first window that shows it
  useEffect(() => {
    if (runId !== null) tried.current = false;
    if (startsItself) startOnce();
  }, [runId, startsItself]);

  const reload = () => {
    setPage(null);
    setReloads((count) => count + 1);
  };
  const retry = (
    <Button size="sm" variant="outline" disabled={!canRun || busy} onClick={() => start()}>
      <RotateCwIcon />
      <T>Try again</T>
    </Button>
  );

  const notice = ((): ReactNode => {
    switch (status) {
      case "needs-approval":
        return plugin === undefined ? null : (
          <ApprovalNotice
            plugin={plugin}
            busy={busy}
            canRun={canRun}
            error={commandError}
            onApprove={(digest) => start({ approve: digest })}
          />
        );
      case "starting":
        return (
          <SidePanelNotice icon={<Spinner />} title={<T>Starting…</T>}>
            <Logs lines={plugin?.recentLogs ?? []} />
          </SidePanelNotice>
        );
      case "stopped":
        return startsItself ? (
          <SidePanelNotice icon={<Spinner />} title={<T>Starting…</T>} />
        ) : (
          <SidePanelNotice
            icon={<BlocksIcon />}
            title={<T>This side panel is stopped</T>}
            description={plugin?.description}
          >
            <Button size="sm" disabled={!canRun || busy} onClick={() => start()}>
              <PlayIcon />
              <T>Start</T>
            </Button>
          </SidePanelNotice>
        );
      case "failed":
        return (
          <SidePanelNotice
            icon={<CircleAlertIcon />}
            title={<T>This side panel is not running</T>}
            description={
              commandError ?? (plugin?.process._tag === "failed" ? plugin.process.error : undefined)
            }
          >
            <Logs lines={plugin?.recentLogs ?? []} />
            {retry}
          </SidePanelNotice>
        );
      case "not-found":
        return (
          <SidePanelNotice
            icon={<BlocksIcon />}
            title={<T>This side panel is no longer installed</T>}
            description={<T>Its project does not have it any more.</T>}
          />
        );
      case "loading":
        return <SidePanelNotice icon={<Spinner />} title={<T>Loading page…</T>} />;
      case "ready":
        return null;
      default:
        return (
          <SidePanelNotice
            icon={<CircleAlertIcon />}
            title={<T>The page did not load</T>}
            description={<T>Check your connection and try again.</T>}
          >
            <Button size="sm" variant="outline" onClick={reload}>
              <RefreshCwIcon />
              <T>Reload</T>
            </Button>
          </SidePanelNotice>
        );
    }
  })();

  return (
    <SidePanelChrome
      mode={mode}
      name={panel.name}
      tools={offeredTools}
      actions={
        <>
          {canRun && runId !== null ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Restart side panel`}
              disabled={busy}
              onClick={() => start({ restart: true })}
            >
              <RotateCwIcon />
            </Button>
          ) : null}
          {canRun && (runId !== null || plugin?.process._tag === "starting") ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Stop side panel`}
              disabled={busy}
              onClick={stop}
            >
              <SquareIcon />
            </Button>
          ) : null}
        </>
      }
      onRemove={onRemove}
      onClose={onClose}
      notice={notice}
    >
      {runId === null || projectId === null ? null : (
        <PluginPage
          key={`${runId} ${reloads}`}
          threadRef={threadRef}
          input={{ projectId, plugin: panel.plugin }}
          title={panel.name}
          context={{ threadId, title: threadTitle }}
          onConnect={(connected) => {
            frame.current = connected;
          }}
          onState={(state) => setPage({ runId, state })}
          onTools={setTools}
          onSuggestPrompt={suggestPrompt}
        />
      )}
    </SidePanelChrome>
  );
}

/** Asks for this viewer's address of the running page, then frames it. */
function PluginPage({
  threadRef: { environmentId },
  input,
  ...frame
}: Omit<Parameters<typeof SidePanelPageFrame>[0], "kind" | "src"> &
  Pick<SidePanelViewProps, "threadRef"> & { readonly input: SidePanelPluginInput }) {
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const loadPage = useAtomCommand(sidePanelEnvironment.page, { reportFailure: false });
  const [path, setPath] = useState<string | null>(null);
  const load = useEffectEvent((isCurrent: () => boolean) => {
    void loadPage({ environmentId, input }).then((page) => {
      if (!isCurrent()) return;
      if (page._tag === "Success") setPath(page.value.path);
      else frame.onState("unreachable");
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server issues each viewer a private address for the run this component is keyed by
  useEffect(() => {
    let current = true;
    load(() => current);
    return () => {
      current = false;
    };
  }, []);

  if (path === null || connection === null) return null;
  return (
    <SidePanelPageFrame kind="plugin" src={new URL(path, connection.httpBaseUrl).href} {...frame} />
  );
}

function ApprovalNotice({
  plugin,
  busy,
  canRun,
  error,
  onApprove,
}: {
  readonly plugin: SidePanelPlugin;
  readonly busy: boolean;
  readonly canRun: boolean;
  readonly error: string | null;
  readonly onApprove: (digest: string) => void;
}) {
  const { approval } = plugin;
  if (approval === null) return null;
  const env = Object.entries(approval.env);
  return (
    <SidePanelNotice
      icon={<ShieldAlertIcon />}
      title={<T>Trust this side panel?</T>}
      description={
        plugin.addedByAgent ? (
          <T>
            An agent added it. It runs this command on the thread&apos;s machine, with the same
            access to files and the network as you.
          </T>
        ) : (
          <T>
            It comes from this repository&apos;s t3.json. It runs this command on the thread&apos;s
            machine, with the same access to files and the network as you.
          </T>
        )
      }
    >
      <div
        dir="ltr"
        className="w-full rounded-md border border-border bg-muted/40 p-3 text-left font-mono text-xs wrap-anywhere"
      >
        {env.map(([name, value]) => (
          <div key={name} className="text-muted-foreground">
            {name}={value}
          </div>
        ))}
        <div className="whitespace-pre-wrap text-foreground">{plugin.command}</div>
        <div className="mt-1 text-muted-foreground">
          <T>
            in <Var>{plugin.directory}</Var>
          </T>
        </div>
      </div>
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      )}
      <Button size="sm" disabled={!canRun || busy} onClick={() => onApprove(approval.digest)}>
        {busy ? <Spinner size="xs" /> : <PlayIcon />}
        <T>Trust &amp; launch</T>
      </Button>
      {canRun ? null : (
        <p className="text-xs text-muted-foreground">
          <T>Only someone who may use this machine&apos;s terminals can start it.</T>
        </p>
      )}
    </SidePanelNotice>
  );
}

function Logs({ lines }: { readonly lines: ReadonlyArray<string> }) {
  if (lines.length === 0) return null;
  return (
    <pre
      dir="ltr"
      className="max-h-56 w-full overflow-auto rounded-md border border-border bg-muted/40 p-2.5 text-left font-mono text-2xs text-muted-foreground"
    >
      {lines.join("\n")}
    </pre>
  );
}
