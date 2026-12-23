import type { SidePanelTool } from "@t3tools/contracts/sidePanel";
import { part, plural, T, useGT } from "gt-react";
import { Trash2Icon, WrenchIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";

import { textDirection } from "~/textDirection";

import { PreviewPanelShell, type PreviewPanelMode } from "../preview/PreviewPanelShell";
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

/** A side panel's bar and page. A `notice` covers the page, which stays loaded behind it. */
export function SidePanelChrome(props: {
  readonly mode: PreviewPanelMode;
  readonly name: string;
  readonly badge?: ReactNode;
  readonly tools?: ReadonlyArray<SidePanelTool>;
  readonly actions?: ReactNode;
  readonly onRemove?: (() => void) | undefined;
  /** For a place without a tab to close. */
  readonly onClose?: (() => void) | undefined;
  readonly notice: ReactNode;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { name, badge, tools = [], notice } = props;
  return (
    <PreviewPanelShell mode={props.mode} workspaceLabel={name}>
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span
              className="min-w-0 truncate text-xs font-medium text-foreground"
              dir={textDirection(name)}
            >
              {name}
            </span>
            {badge}
          </div>
          {tools.length > 0 ? <ToolsPopover tools={tools} /> : null}
          {props.actions}
          {props.onRemove ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Remove from thread`}
              onClick={props.onRemove}
            >
              <Trash2Icon />
            </Button>
          ) : null}
          {props.onClose ? (
            <Button variant="ghost" size="icon-xs" aria-label={gt`Close`} onClick={props.onClose}>
              <XIcon />
            </Button>
          ) : null}
        </div>
        <div className="relative min-h-0 flex-1">
          {props.children ? (
            <div className="size-full" inert={notice !== null}>
              {props.children}
            </div>
          ) : null}
          {notice === null ? null : (
            <div className="absolute inset-0 flex overflow-y-auto bg-background">{notice}</div>
          )}
        </div>
      </div>
    </PreviewPanelShell>
  );
}

export function SidePanelNotice(props: {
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
