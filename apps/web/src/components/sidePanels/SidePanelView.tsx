import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ScopedThreadRef,
  SidePanelStatus,
  SidePanelTool,
  ThreadSidePanel,
} from "@t3tools/contracts";
import { flamingoEmbedUrl } from "@t3tools/shared/flamingoEmbed";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  BlocksIcon,
  CircleAlertIcon,
  LockIcon,
  RefreshCwIcon,
  Trash2Icon,
  WrenchIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { isDockyardCloud } from "~/cloud/publicConfig";
import { isElectron } from "~/env";
import { isLoopbackHostname } from "~/environments/primary/target";
import { DOCKYARD_ORIGIN } from "~/lib/dockyardApi";
import type { FlamingoFrame, FlamingoFrameEvents } from "~/sidePanels/flamingoFrame";
import { offerSidePanel } from "~/sidePanels/sidePanelBridge";
import { useSidePanelSuggestionStore } from "~/sidePanels/sidePanelSuggestionStore";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { textDirection } from "~/textDirection";

import { PreviewPanelShell, type PreviewPanelMode } from "../preview/PreviewPanelShell";
import { useLocalDockyardLinkState } from "../settings/DockyardMachines";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { FlamingoPageFrame } from "./FlamingoPageFrame";

const MAX_COPY_NAME_CHARS = 80;
const NO_TOOLS: ReadonlyArray<SidePanelTool> = [];

type PageState = Parameters<FlamingoFrameEvents["onState"]>[0];

/**
 * The address to frame, or null for a page the app must not show. A frame keeps its own origin, so
 * one on the app's origin, such as a file an agent wrote, could reach into the app.
 */
function framedUrl(pageUrl: string): string | null {
  const url = flamingoEmbedUrl(pageUrl);
  return url === null || new URL(url).origin === window.location.origin ? null : url;
}

interface SidePanelViewProps {
  readonly mode: PreviewPanelMode;
  readonly threadRef: ScopedThreadRef;
  readonly threadTitle: string;
  /** Undefined once the panel was removed from the thread. */
  readonly panel: ThreadSidePanel | undefined;
  /** Whether this viewer may change the thread. Others only see the page. */
  readonly canOperate: boolean;
  readonly onRemoved?: () => void;
  /** For a place without a tab to close. */
  readonly onClose?: () => void;
}

export function SidePanelView(props: SidePanelViewProps) {
  const { panel } = props;
  if (panel !== undefined) return <ThreadSidePanelView {...props} panel={panel} />;
  return (
    <PreviewPanelShell mode={props.mode}>
      <Notice icon={<BlocksIcon />} title={<T>This side panel was removed from the thread</T>}>
        {props.onClose ? (
          <Button size="sm" variant="outline" onClick={props.onClose}>
            <T context="verb, closes a panel">Close</T>
          </Button>
        ) : null}
      </Notice>
    </PreviewPanelShell>
  );
}

function ThreadSidePanelView({
  mode,
  threadRef,
  threadTitle,
  panel,
  canOperate,
  onRemoved,
  onClose,
}: SidePanelViewProps & { readonly panel: ThreadSidePanel }) {
  const gt = useGT();
  const m = useMessages();
  const [pageState, setPageState] = useState<PageState>("loading");
  const [tools, setTools] = useState(NO_TOOLS);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  const frame = useRef<FlamingoFrame>(null);
  const setSidePanel = useOrchestrationCommand(threadEnvironment.setSidePanel, {
    reportFailure: false,
  });
  const sidePanelCopied = useOrchestrationCommand(threadEnvironment.sidePanelCopied, {
    reportFailure: false,
  });

  const src = framedUrl(panel.url);
  const status: SidePanelStatus =
    panel.copyPending && pageState === "ready"
      ? copyError === null
        ? "copying"
        : "copy-failed"
      : pageState;
  // The tools of a page still to be copied would act on the other thread's page.
  const offeredTools = status === "ready" ? tools : NO_TOOLS;
  const failureText = (cause: unknown) =>
    errorDisplayMessage(cause, m) ?? thrownErrorMessage(cause, m);

  const copyPage = async () => {
    const page = frame.current;
    if (page === null) return;
    setCopyError(null);
    const copy = await page.clone(
      `${panel.name}: ${threadTitle}`.slice(0, MAX_COPY_NAME_CHARS),
      `${threadRef.environmentId}:${threadRef.threadId}:${panel.id}`,
    );
    // Reloaded or closed meanwhile. The page that replaced it asks again, with the same key.
    if (frame.current !== page) return;
    if (!copy.ok) return setCopyError(copy.error);
    const saved = await sidePanelCopied({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, panelId: panel.id, url: copy.url },
    });
    if (saved._tag === "Failure") {
      setCopyError(failureText(squashAtomCommandFailure(saved)) ?? "");
      return;
    }
    if (copy.partial) {
      toastManager.add({
        type: "warning",
        title: gt`Part of ${{ panel: panel.name }} was not copied`,
        description: gt`Its page holds records you do not have access to.`,
      });
    }
  };

  const remove = async () => {
    const removed = await setSidePanel({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, panelId: panel.id, panel: null },
    });
    if (removed._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not remove ${{ panel: panel.name }}`,
        description: failureText(squashAtomCommandFailure(removed)),
      });
      return;
    }
    toastManager.add({
      type: "info",
      title: gt`Removed ${{ panel: panel.name }} from this thread`,
      description: gt`The page and its data are still in Flamingo.`,
    });
    onRemoved?.();
  };

  const offer = useRef<ReturnType<typeof offerSidePanel>>(null);
  const callTool = useEffectEvent(async (name: string, args: Readonly<Record<string, unknown>>) => {
    if (frame.current === null || status !== "ready") {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- tool error returned to the agent
      return { _tag: "failed" as const, error: `The side panel is not ready (${status}).` };
    }
    const reply = await frame.current.call(name, args);
    return reply.ok
      ? { _tag: "done" as const, ...("result" in reply ? { result: reply.result } : {}) }
      : { _tag: "failed" as const, error: reply.error };
  });
  const reportPage = useEffectEvent(() => offer.current?.report({ status, tools: offeredTools }));
  const { environmentId, threadId } = threadRef;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offers the page's tools to agents through the server for as long as it is open
  useEffect(() => {
    if (!canOperate) return;
    offer.current = offerSidePanel({
      threadRef: { environmentId, threadId },
      panelId: panel.id,
      call: (name, args) => callTool(name, args),
    });
    reportPage();
    return () => {
      offer.current?.close();
      offer.current = null;
    };
  }, [canOperate, environmentId, threadId, panel.id]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server what the open page now shows and offers
  useEffect(() => {
    offer.current?.report({ status, tools: offeredTools });
  }, [status, offeredTools]);

  const reload = () => setReloads((count) => count + 1);

  const notice = ((): ReactNode => {
    if (src === null) {
      return (
        <Notice
          icon={<CircleAlertIcon />}
          title={<T>This page cannot be shown here</T>}
          description={<T>Side panels show pages from Flamingo.</T>}
        />
      );
    }
    switch (status) {
      case "loading":
        return <Notice icon={<Spinner />} title={<T>Loading page…</T>} />;
      case "unreachable":
        return (
          <Notice
            icon={<CircleAlertIcon />}
            title={<T>The page did not load</T>}
            description={<T>Check your connection and try again.</T>}
          >
            <Button size="sm" variant="outline" onClick={reload}>
              <RefreshCwIcon />
              <T>Reload</T>
            </Button>
          </Notice>
        );
      case "sign-in":
        return <SignInNotice environmentId={environmentId} onRetry={reload} />;
      case "no-access":
        return (
          <Notice
            icon={<LockIcon />}
            title={<T>You do not have access to this page</T>}
            description={
              <T>
                It may belong to a workspace you are not in, or have been made outside Dockyard 7.
              </T>
            }
          />
        );
      case "copying":
        return canOperate ? (
          <Notice
            icon={<Spinner />}
            title={<T>Copying this page for the fork…</T>}
            description={<T>Changes here will not affect the original thread.</T>}
          />
        ) : (
          <Notice icon={<BlocksIcon />} title={<T>This page has not been copied yet</T>} />
        );
      case "copy-failed":
        return (
          <Notice
            icon={<CircleAlertIcon />}
            title={<T>Could not copy this page for the fork</T>}
            description={copyError}
          >
            <Button size="sm" variant="outline" onClick={() => void copyPage()}>
              <RefreshCwIcon />
              <T>Try again</T>
            </Button>
          </Notice>
        );
      default:
        return null;
    }
  })();

  return (
    <PreviewPanelShell mode={mode} workspaceLabel={panel.name}>
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-1.5">
          <span
            className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
            dir={textDirection(panel.name)}
          >
            {panel.name}
          </span>
          {offeredTools.length > 0 ? <ToolsPopover tools={offeredTools} /> : null}
          {src === null ? null : (
            <Button variant="ghost" size="icon-xs" aria-label={gt`Reload page`} onClick={reload}>
              <RefreshCwIcon />
            </Button>
          )}
          {canOperate ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Remove from thread`}
              onClick={() => void remove()}
            >
              <Trash2Icon />
            </Button>
          ) : null}
          {onClose ? (
            <Button variant="ghost" size="icon-xs" aria-label={gt`Close`} onClick={onClose}>
              <XIcon />
            </Button>
          ) : null}
        </div>
        <div className="relative min-h-0 flex-1">
          {src === null ? null : (
            <div className="size-full" inert={notice !== null}>
              <FlamingoPageFrame
                key={`${src} ${reloads}`}
                src={src}
                title={panel.name}
                context={{ threadId, title: threadTitle }}
                onConnect={(connected) => {
                  frame.current = connected;
                }}
                onState={(next) => {
                  setPageState(next);
                  if (next === "ready" && panel.copyPending && canOperate) void copyPage();
                }}
                onTools={setTools}
                onSuggestPrompt={({ text, label }) => {
                  if (!canOperate || status !== "ready") return;
                  useSidePanelSuggestionStore.getState().suggest(threadRef, {
                    panelId: panel.id,
                    panelName: panel.name,
                    prompt: text,
                    ...(label ? { label } : {}),
                  });
                }}
              />
            </div>
          )}
          {notice === null ? null : (
            <div className="absolute inset-0 flex overflow-y-auto bg-background">{notice}</div>
          )}
        </div>
      </div>
    </PreviewPanelShell>
  );
}

/** Dockyard 7 cannot say who the viewer is: a guest on this server, or a session that ended. */
function SignInNotice({
  environmentId,
  onRetry,
}: {
  readonly environmentId: EnvironmentId;
  readonly onRetry: () => void;
}) {
  const turnedOff = useLocalDockyardLinkState(environmentId)?.status === "disabled";
  const startHere = !isElectron && isLoopbackHostname(window.location.hostname);
  if (turnedOff) {
    return (
      <Notice
        icon={<UserIcon />}
        title={<T>This page needs Dockyard 7</T>}
        description={<T>Signing in to Dockyard 7 is turned off on this machine.</T>}
      />
    );
  }
  return (
    <Notice
      icon={<UserIcon />}
      title={<T>Sign in to Dockyard 7</T>}
      description={<T>Dockyard 7 tells the page who you are, so it opens without another login.</T>}
    >
      {isDockyardCloud() ? (
        <Button size="sm" onClick={() => window.location.reload()}>
          <T>Sign in</T>
        </Button>
      ) : startHere ? (
        <Button
          size="sm"
          onClick={() => {
            window.location.assign("/api/dockyard/browser-login");
          }}
        >
          <T>Sign in</T>
        </Button>
      ) : (
        <Button
          size="sm"
          render={<a href={DOCKYARD_ORIGIN} target="_blank" rel="noopener noreferrer" />}
        >
          <T>Open Dockyard 7</T>
        </Button>
      )}
      <Button size="sm" variant="outline" onClick={onRetry}>
        <T>Try again</T>
      </Button>
    </Notice>
  );
}

function Notice(props: {
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <Empty size="compact" role="status">
      <EmptyHeader>
        <EmptyMedia variant="icon">{props.icon}</EmptyMedia>
        <EmptyTitle>{props.title}</EmptyTitle>
        {props.description ? <EmptyDescription>{props.description}</EmptyDescription> : null}
      </EmptyHeader>
      {props.children ? <EmptyContent>{props.children}</EmptyContent> : null}
    </Empty>
  );
}

function ToolsPopover({ tools }: { readonly tools: ReadonlyArray<SidePanelTool> }) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button variant="ghost" size="xs">
            <WrenchIcon />
            {gt`${plural(
              { count: tools.length },
              {
                one: part`${{ count: tools.length }} tool`,
                other: part`${{ count: tools.length }} tools`,
              },
            )}`}
          </Button>
        }
      />
      <PopoverPopup side="bottom" align="end" className="w-80">
        <div className="flex max-h-72 flex-col gap-2 overflow-y-auto">
          <p className="text-xs text-muted-foreground">
            <T>Agents in this thread can use these tools while the panel is open.</T>
          </p>
          {tools.map((tool) => (
            <div key={tool.name}>
              <div className="font-mono text-xs font-medium wrap-anywhere text-foreground">
                {tool.name}
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">{tool.description}</p>
            </div>
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
