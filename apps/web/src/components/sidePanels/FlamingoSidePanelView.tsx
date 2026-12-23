import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FlamingoSidePanel, SidePanelTool } from "@t3tools/contracts/sidePanel";
import { flamingoEmbedUrl } from "@t3tools/shared/flamingoEmbed";
import { T, useGT } from "gt-react";
import { CircleAlertIcon, LockIcon, RefreshCwIcon, UserIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

import { isDockyardCloud } from "~/cloud/publicConfig";
import { isElectron } from "~/env";
import { isLoopbackHostname } from "~/environments/primary/target";
import { DOCKYARD_ORIGIN } from "~/lib/dockyardApi";
import type { SidePanelFrame, SidePanelFrameEvents } from "~/sidePanels/sidePanelFrame";

import { useLocalDockyardLinkState } from "../settings/DockyardMachines";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SidePanelChrome, SidePanelNotice } from "./SidePanelChrome";
import { SidePanelPageFrame } from "./SidePanelPageFrame";
import type { SidePanelViewProps } from "./SidePanelView";
import { useThreadSidePanel } from "./useThreadSidePanel";

const NO_TOOLS: ReadonlyArray<SidePanelTool> = [];

type PageState = Parameters<SidePanelFrameEvents["onState"]>[0];

/**
 * The address to frame, or null for a page the app must not show. A frame keeps its own origin, so
 * one on the app's origin, such as a file an agent wrote, could reach into the app.
 */
function framedUrl(pageUrl: string): string | null {
  const url = flamingoEmbedUrl(pageUrl);
  return url === null || new URL(url).origin === window.location.origin ? null : url;
}

export function FlamingoSidePanelView({
  mode,
  threadRef,
  threadTitle,
  panel,
  canOperate,
  onRemoved,
  onClose,
}: SidePanelViewProps & { readonly panel: FlamingoSidePanel }) {
  const gt = useGT();
  const [status, setStatus] = useState<PageState>("loading");
  const [tools, setTools] = useState(NO_TOOLS);
  const [reloads, setReloads] = useState(0);
  const frame = useRef<SidePanelFrame>(null);

  const { environmentId, threadId } = threadRef;
  const src = framedUrl(panel.url);
  const offeredTools = status === "ready" ? tools : NO_TOOLS;
  const { onRemove, suggestPrompt } = useThreadSidePanel({
    threadRef,
    panel,
    canOperate,
    status,
    tools: offeredTools,
    frame,
    removedDescription: gt`The page and its data are still in Flamingo.`,
    onRemoved,
  });

  const reload = () => setReloads((count) => count + 1);

  const notice = ((): ReactNode => {
    if (src === null) {
      return (
        <SidePanelNotice
          icon={<CircleAlertIcon />}
          title={<T>This page cannot be shown here</T>}
          description={<T>Side panels show pages from Flamingo.</T>}
        />
      );
    }
    switch (status) {
      case "loading":
        return <SidePanelNotice icon={<Spinner />} title={<T>Loading page…</T>} />;
      case "unreachable":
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
      case "sign-in":
        return <SignInNotice environmentId={environmentId} onRetry={reload} />;
      case "no-access":
        return (
          <SidePanelNotice
            icon={<LockIcon />}
            title={<T>You do not have access to this page</T>}
            description={
              <T>
                It may belong to a workspace you are not in, or have been made outside Dockyard 7.
              </T>
            }
          />
        );
      default:
        return null;
    }
  })();

  return (
    <SidePanelChrome
      mode={mode}
      name={panel.name}
      tools={offeredTools}
      actions={
        src === null ? null : (
          <Button variant="ghost" size="icon-xs" aria-label={gt`Reload page`} onClick={reload}>
            <RefreshCwIcon />
          </Button>
        )
      }
      onRemove={onRemove}
      onClose={onClose}
      notice={notice}
    >
      {src === null ? null : (
        <SidePanelPageFrame
          key={`${src} ${reloads}`}
          kind="flamingo"
          src={src}
          title={panel.name}
          context={{ threadId, title: threadTitle }}
          onConnect={(connected) => {
            frame.current = connected;
          }}
          onState={setStatus}
          onTools={setTools}
          onSuggestPrompt={suggestPrompt}
        />
      )}
    </SidePanelChrome>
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
      <SidePanelNotice
        icon={<UserIcon />}
        title={<T>This page needs Dockyard 7</T>}
        description={<T>Signing in to Dockyard 7 is turned off on this machine.</T>}
      />
    );
  }
  return (
    <SidePanelNotice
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
    </SidePanelNotice>
  );
}
