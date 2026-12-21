import type { ScopedThreadRef, SidePanelId, ThreadSidePanel } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { BlocksIcon } from "lucide-react";

import { textDirection } from "~/textDirection";
import { SidePanelView } from "../../sidePanels/SidePanelView";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";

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

/** A page beside a teammate's thread. Flamingo decides whether the viewer can see or change it. */
export function SharedThreadSidePanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly threadTitle: string;
  readonly panel: ThreadSidePanel | undefined;
  readonly onClose: () => void;
}) {
  return (
    <aside className="flex w-md max-w-1/2 shrink-0 flex-col border-s border-border max-md:absolute max-md:inset-0 max-md:z-10 max-md:w-full max-md:max-w-none">
      <SidePanelView mode="embedded" canOperate={false} {...props} />
    </aside>
  );
}
