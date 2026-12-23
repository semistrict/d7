import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type SidePanelId,
  type ThreadSidePanel,
  isPluginSidePanel,
} from "@t3tools/contracts/sidePanel";
import { part, plural, T, useGT } from "gt-react";
import { BlocksIcon, CircleAlertIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { textDirection } from "~/textDirection";
import { FlamingoSidePanelView } from "../../sidePanels/FlamingoSidePanelView";
import { SidePanelChrome, SidePanelNotice } from "../../sidePanels/SidePanelChrome";
import { SidePanelPageFrame } from "../../sidePanels/SidePanelPageFrame";
import { RemovedSidePanel } from "../../sidePanels/SidePanelView";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import { Spinner } from "../../ui/spinner";

/** Opens one of the side panels of a teammate's thread. */
export function SharedThreadSidePanelMenu(props: {
  readonly panels: ReadonlyArray<ThreadSidePanel>;
  readonly onOpen: (panelId: SidePanelId) => void;
}) {
  const gt = useGT();
  const { panels } = props;
  if (panels.length === 0) return null;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="xs"
            variant="ghost-muted"
            aria-label={gt`${plural(
              { count: panels.length },
              {
                one: part`${{ count: panels.length }} side panel`,
                other: part`${{ count: panels.length }} side panels`,
              },
            )}`}
          >
            <BlocksIcon />
            <span className="tabular-nums">{panels.length}</span>
          </Button>
        }
      />
      <MenuPopup align="end">
        {panels.map((panel) => (
          <MenuItem key={panel.id} onClick={() => props.onOpen(panel.id)}>
            <BlocksIcon />
            <span className="min-w-0 truncate" dir={textDirection(panel.name)}>
              {panel.name}
            </span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/**
 * A page beside a teammate's thread. Flamingo decides whether the viewer can see or change its
 * page. A local page is on the owner's machine, and others only look at it.
 */
export function SharedThreadSidePanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly threadTitle: string;
  readonly panel: ThreadSidePanel | undefined;
  /** Where the panel's local page can be seen, while it runs. */
  readonly pageUrl: string | undefined;
  readonly onClose: () => void;
}) {
  const { panel, pageUrl, ...view } = props;
  return (
    <aside className="flex w-md max-w-1/2 shrink-0 flex-col border-s border-border max-md:absolute max-md:inset-0 max-md:z-10 max-md:w-full max-md:max-w-none">
      {panel === undefined ? (
        <RemovedSidePanel mode="embedded" onClose={props.onClose} />
      ) : isPluginSidePanel(panel) ? (
        <ViewOnlySidePanel {...view} name={panel.name} pageUrl={pageUrl} />
      ) : (
        <FlamingoSidePanelView {...view} mode="embedded" canOperate={false} panel={panel} />
      )}
    </aside>
  );
}

function ViewOnlySidePanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly threadTitle: string;
  readonly name: string;
  readonly pageUrl: string | undefined;
  readonly onClose: () => void;
}) {
  const { threadRef, threadTitle, name, pageUrl } = props;
  const [page, setPage] = useState<{ readonly url: string; readonly ready: boolean } | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  const ready = page !== null && page.url === pageUrl && page.ready;
  const notice =
    pageUrl === undefined ? (
      <SidePanelNotice
        icon={<BlocksIcon />}
        title={<T>This side panel is not running</T>}
        description={<T>It runs on the thread owner&apos;s machine.</T>}
      />
    ) : failedUrl === pageUrl ? (
      <SidePanelNotice
        icon={<CircleAlertIcon />}
        title={<T>The page did not load</T>}
        description={<T>Check your connection and try again.</T>}
      >
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setFailedUrl(null);
            setReloads((count) => count + 1);
          }}
        >
          <RefreshCwIcon />
          <T>Reload</T>
        </Button>
      </SidePanelNotice>
    ) : ready ? null : (
      <SidePanelNotice icon={<Spinner />} title={<T>Loading page…</T>} />
    );
  return (
    <SidePanelChrome
      mode="embedded"
      name={name}
      badge={
        <Badge variant="outline" size="sm">
          <T>View only</T>
        </Badge>
      }
      onClose={props.onClose}
      notice={notice}
    >
      {pageUrl === undefined ? null : (
        <SidePanelPageFrame
          key={`${pageUrl} ${reloads}`}
          kind="plugin"
          src={pageUrl}
          title={name}
          context={{ threadId: threadRef.threadId, title: threadTitle }}
          onState={(state) => {
            setPage({ url: pageUrl, ready: state === "ready" });
            if (state === "unreachable") setFailedUrl(pageUrl);
          }}
          onTools={ignore}
          onSuggestPrompt={ignore}
        />
      )}
    </SidePanelChrome>
  );
}

const ignore = () => undefined;
