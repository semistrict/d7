import {
  EllipsisIcon,
  PanelBottomIcon,
  PanelRightIcon,
  SquareMenuIcon,
  Maximize2Icon,
  Minimize2Icon,
} from "lucide-react";
import { T, useGT } from "gt-react";
import { memo, type ReactNode, useLayoutEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { requestWorkspaceContentFocus } from "~/lib/workspaceFocus";

import type { ThreadPanelPresentation } from "../../rightPanelLayout";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "../ui/menu";
import { PopoverCreateHandle, PopoverTrigger } from "../ui/popover";
import { useMobileSidebarSheetMounted } from "../ui/sidebar";
import { Toggle } from "../ui/toggle";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { preloadThreadTerminalDrawer } from "../PersistentThreadTerminals";

/** Matches the right inset of `ThreadPanelHeaderControl`. */
const THREAD_PANEL_HEADER_INSET_PX = 12;

export interface PanelLayoutControlsProps {
  showThreadPanelControl?: boolean;
  showTerminalControl?: boolean;
  showRightPanelControl?: boolean;
  showMaximizeControl?: boolean;
  rightPanelMaximized?: boolean;
  rightPanelMaximizeShortcutLabel?: string | null;
  onToggleRightPanelMaximized?: () => void;
  terminalAvailable: boolean;
  terminalOpen: boolean;
  terminalShortcutLabel: string | null;
  threadPanelOpen: boolean;
  threadPanelPresentation: ThreadPanelPresentation;
  threadPanelPopoverHandle?: ReturnType<typeof PopoverCreateHandle>;
  threadPanelShortcutLabel: string | null;
  rightPanelAvailable: boolean;
  rightPanelOpen: boolean;
  rightPanelShortcutLabel: string | null;
  rightPanelUnavailableLabel?: string;
  onToggleTerminal: () => void;
  onToggleThreadPanel: () => void;
  onToggleRightPanel: () => void;
}

export const PanelLayoutControls = memo(function PanelLayoutControls({
  showThreadPanelControl = true,
  showTerminalControl = true,
  showRightPanelControl = true,
  showMaximizeControl = false,
  rightPanelMaximized = false,
  rightPanelMaximizeShortcutLabel = null,
  onToggleRightPanelMaximized,
  terminalAvailable,
  terminalOpen,
  terminalShortcutLabel,
  threadPanelOpen,
  threadPanelPresentation,
  threadPanelPopoverHandle,
  threadPanelShortcutLabel,
  rightPanelAvailable,
  rightPanelOpen,
  rightPanelShortcutLabel,
  rightPanelUnavailableLabel,
  onToggleTerminal,
  onToggleThreadPanel,
  onToggleRightPanel,
}: PanelLayoutControlsProps) {
  const gt = useGT();
  const ownerDocument = useOwnerWindow().document;
  const closeFromPanelByPointer = useRef(false);
  const isCompactViewport = useMediaQuery("max-sm");
  const visibleControlCount =
    Number(showThreadPanelControl) +
    Number(showTerminalControl) +
    Number(showRightPanelControl) +
    Number(showMaximizeControl && rightPanelOpen && onToggleRightPanelMaximized !== undefined);

  if (isCompactViewport && visibleControlCount > 1) {
    const anyPanelActive =
      (showThreadPanelControl && threadPanelOpen) ||
      (showTerminalControl && terminalOpen) ||
      (showRightPanelControl && rightPanelOpen);
    return (
      <div
        className="flex h-full shrink-0 items-center [-webkit-app-region:no-drag]"
        data-panel-layout-controls
      >
        <Menu
          onOpenChange={(open) => {
            if (!open) closeFromPanelByPointer.current = false;
          }}
        >
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt`Workspace panels`}
                    data-panel-layout-menu-trigger="true"
                    onPointerDown={() => {
                      closeFromPanelByPointer.current =
                        rightPanelOpen &&
                        ownerDocument.activeElement?.closest('[data-workspace-area="panel"]') !=
                          null;
                    }}
                  />
                }
              />
            }
            label={gt`Workspace panels`}
            side="bottom"
          >
            <EllipsisIcon className="size-4" />
            {anyPanelActive ? (
              <span
                aria-hidden
                className="pointer-events-none absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary"
              />
            ) : null}
          </SharedTooltipTrigger>
          <MenuPopup align="end">
            {showThreadPanelControl ? (
              <MenuCheckboxItem
                checked={threadPanelOpen}
                indicatorPlacement="end"
                onCheckedChange={onToggleThreadPanel}
                closeOnClick
              >
                <span className="flex items-center gap-2">
                  <SquareMenuIcon className="size-4 text-muted-foreground" />
                  <span>
                    <T>Thread details</T>
                  </span>
                  {threadPanelShortcutLabel ? (
                    <MenuShortcut>{threadPanelShortcutLabel}</MenuShortcut>
                  ) : null}
                </span>
              </MenuCheckboxItem>
            ) : null}
            {showTerminalControl ? (
              <MenuCheckboxItem
                checked={terminalOpen}
                disabled={!terminalAvailable}
                indicatorPlacement="end"
                onPointerEnter={terminalAvailable ? preloadThreadTerminalDrawer : undefined}
                onFocus={terminalAvailable ? preloadThreadTerminalDrawer : undefined}
                onCheckedChange={onToggleTerminal}
                closeOnClick
              >
                <span className="flex items-center gap-2">
                  <PanelBottomIcon className="size-4 text-muted-foreground" />
                  <span>
                    <T>Terminal</T>
                  </span>
                  {terminalShortcutLabel ? (
                    <MenuShortcut>{terminalShortcutLabel}</MenuShortcut>
                  ) : null}
                </span>
              </MenuCheckboxItem>
            ) : null}
            {showRightPanelControl ? (
              <MenuCheckboxItem
                checked={rightPanelOpen}
                disabled={!rightPanelAvailable}
                indicatorPlacement="end"
                onCheckedChange={(checked) => {
                  const shouldFocusChat = !checked && closeFromPanelByPointer.current;
                  closeFromPanelByPointer.current = false;
                  onToggleRightPanel();
                  if (shouldFocusChat) requestWorkspaceContentFocus(ownerDocument);
                }}
                closeOnClick
              >
                <span className="flex items-center gap-2">
                  <PanelRightIcon className="size-4 text-muted-foreground" />
                  <span>
                    <T>Right panel</T>
                  </span>
                  {rightPanelShortcutLabel ? (
                    <MenuShortcut>{rightPanelShortcutLabel}</MenuShortcut>
                  ) : null}
                </span>
              </MenuCheckboxItem>
            ) : null}
            {showMaximizeControl && rightPanelOpen && onToggleRightPanelMaximized ? (
              <>
                <MenuSeparator />
                <MenuItem onClick={onToggleRightPanelMaximized}>
                  {rightPanelMaximized ? (
                    <Minimize2Icon className="size-4" />
                  ) : (
                    <Maximize2Icon className="size-4" />
                  )}
                  <span>
                    {rightPanelMaximized ? <T>Restore panel size</T> : <T>Maximize panel</T>}
                  </span>
                  {rightPanelMaximizeShortcutLabel ? (
                    <MenuShortcut>{rightPanelMaximizeShortcutLabel}</MenuShortcut>
                  ) : null}
                </MenuItem>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
    );
  }

  const threadPanelToggle = (
    <Toggle
      className="relative shrink-0 [-webkit-app-region:no-drag]"
      pressed={threadPanelOpen}
      onPressedChange={threadPanelPresentation === "popover" ? undefined : onToggleThreadPanel}
      aria-label={gt`Toggle thread details panel`}
      variant="ghost"
      size="sm"
    >
      <SquareMenuIcon className="size-4" />
    </Toggle>
  );
  const threadPanelControl = (
    <SharedTooltipTrigger
      render={<span className="flex shrink-0" data-thread-panel-toggle />}
      label={
        threadPanelShortcutLabel
          ? gt`Toggle thread details (${{ shortcut: threadPanelShortcutLabel }})`
          : gt`Toggle thread details`
      }
      side="bottom"
    >
      {threadPanelPresentation === "popover" ? (
        <PopoverTrigger handle={threadPanelPopoverHandle} render={threadPanelToggle} />
      ) : (
        threadPanelToggle
      )}
    </SharedTooltipTrigger>
  );

  return (
    <div
      className="flex h-full shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
      data-panel-layout-controls
    >
      {showThreadPanelControl ? threadPanelControl : null}
      {showTerminalControl ? (
        <SharedTooltipTrigger
          render={<span className="flex shrink-0" />}
          label={
            terminalAvailable
              ? terminalShortcutLabel
                ? gt`Toggle terminal drawer (${{ shortcut: terminalShortcutLabel }})`
                : gt`Toggle terminal drawer`
              : gt`Terminal drawer is unavailable`
          }
          side="bottom"
        >
          <Toggle
            className="shrink-0 [-webkit-app-region:no-drag]"
            pressed={terminalOpen}
            onPointerEnter={terminalAvailable ? preloadThreadTerminalDrawer : undefined}
            onFocus={terminalAvailable ? preloadThreadTerminalDrawer : undefined}
            onPressedChange={onToggleTerminal}
            aria-label={gt`Toggle terminal drawer`}
            variant="ghost"
            size="sm"
            disabled={!terminalAvailable}
          >
            <PanelBottomIcon className="size-4" />
          </Toggle>
        </SharedTooltipTrigger>
      ) : null}
      {showRightPanelControl ? (
        <SharedTooltipTrigger
          render={<span className="flex shrink-0" />}
          label={
            rightPanelAvailable
              ? rightPanelShortcutLabel
                ? gt`Toggle right panel (${{ shortcut: rightPanelShortcutLabel }})`
                : gt`Toggle right panel`
              : (rightPanelUnavailableLabel ?? gt`Right panel is unavailable`)
          }
          side="bottom"
        >
          <Toggle
            className="shrink-0 [-webkit-app-region:no-drag]"
            pressed={rightPanelOpen}
            onPointerDown={() => {
              // The press moves focus onto this button, so read where it was first.
              closeFromPanelByPointer.current =
                rightPanelOpen &&
                ownerDocument.activeElement?.closest('[data-workspace-area="panel"]') != null;
            }}
            onPressedChange={(_pressed, { event }) => {
              // Not `instanceof MouseEvent`: a click in a thread pop-out is that window's event.
              const isPointerClick =
                "detail" in event && typeof event.detail === "number" && event.detail > 0;
              const shouldFocusChat = isPointerClick && closeFromPanelByPointer.current;
              closeFromPanelByPointer.current = false;
              onToggleRightPanel();
              if (shouldFocusChat) requestWorkspaceContentFocus(ownerDocument);
            }}
            aria-label={gt`Toggle right panel`}
            data-right-panel-toggle
            variant="ghost"
            size="sm"
            disabled={!rightPanelAvailable}
          >
            <PanelRightIcon className="size-4" />
          </Toggle>
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
});

export const RightPanelMaximizeControl = memo(function RightPanelMaximizeControl({
  maximized,
  onToggle,
  shortcutLabel,
}: {
  maximized: boolean;
  onToggle: () => void;
  shortcutLabel: string | null;
}) {
  const gt = useGT();
  const label = maximized ? gt`Restore panel size` : gt`Maximize panel`;
  const tooltipLabel = shortcutLabel
    ? maximized
      ? gt`Restore panel size (${{ shortcut: shortcutLabel }})`
      : gt`Maximize panel (${{ shortcut: shortcutLabel }})`
    : label;
  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          className="shrink-0 [-webkit-app-region:no-drag]"
          pressed={maximized}
          onPressedChange={onToggle}
          aria-label={label}
          variant="ghost"
          size="sm"
        >
          {maximized ? <Minimize2Icon className="size-4" /> : <Maximize2Icon className="size-4" />}
        </Toggle>
      }
      label={tooltipLabel}
      side="bottom"
    />
  );
});

/** The thread panel toggle on a header whose right side the inline right panel covers. */
export function ThreadPanelHeaderControl(props: PanelLayoutControlsProps) {
  const mobileSidebarSheetMounted = useMobileSidebarSheetMounted();
  return (
    <div
      className={cn(
        "absolute top-[var(--workspace-controls-top)] right-[calc(env(safe-area-inset-right)+0.75rem)] z-50 flex h-[var(--workspace-topbar-height)] items-center [-webkit-app-region:no-drag]",
        mobileSidebarSheetMounted && "hidden",
      )}
      data-workspace-titlebar-controls
    >
      <PanelLayoutControls {...props} showTerminalControl={false} showRightPanelControl={false} />
    </div>
  );
}

/** The window's top-right panel controls, with the maximize toggle while the panel is open. */
export function WorkspaceTitlebarControls(props: {
  readonly showMaximizeControl: boolean;
  readonly rightPanelOpen: boolean;
  readonly animationsActive: boolean;
  readonly maximized: boolean;
  readonly onToggleMaximized: () => void;
  readonly maximizeShortcutLabel: string | null;
  readonly children: ReactNode;
}) {
  const { rightPanelOpen, maximized } = props;
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const previous = useRef({ rightPanelOpen, maximized });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the toggle's slide before the commit that swapped it in paints; the animation is cancelled on change or unmount.
  useLayoutEffect(() => {
    const { rightPanelOpen: wasOpen, maximized: wasMaximized } = previous.current;
    previous.current = { rightPanelOpen, maximized };
    if (!wasOpen || rightPanelOpen || wasMaximized) return;
    const toggle = controlsRef.current?.querySelector("[data-thread-panel-toggle]");
    const panel = toggle?.ownerDocument.querySelector("[data-preview-panel-mode='inline']");
    const timing = panel?.getAnimations()[0]?.effect?.getTiming();
    if (!toggle || !panel || !timing) return;
    // The header's toggle was just removed, so slide this one in from where it sat.
    const headerRight = panel.getBoundingClientRect().left - THREAD_PANEL_HEADER_INSET_PX;
    const offset = headerRight - toggle.getBoundingClientRect().right;
    const animation = toggle.animate(
      [{ transform: `translateX(${offset}px)` }, { transform: "none" }],
      { ...timing, easing: getComputedStyle(panel).transitionTimingFunction },
    );
    return () => animation.cancel();
  }, [rightPanelOpen, maximized]);

  const mobileSidebarSheetMounted = useMobileSidebarSheetMounted();
  return (
    <div
      ref={controlsRef}
      className={cn(
        "pointer-events-none fixed top-[var(--workspace-controls-top)] right-[var(--workspace-controls-right)] z-50 mr-px flex h-[var(--workspace-topbar-height)] items-center gap-1 [-webkit-app-region:no-drag]",
        mobileSidebarSheetMounted && "hidden",
      )}
      data-workspace-titlebar-controls
    >
      {props.showMaximizeControl ? (
        <span
          aria-hidden={!props.rightPanelOpen}
          // Fading out on close would show it beside the thread details toggle that replaces it.
          className={cn(
            "flex shrink-0",
            props.rightPanelOpen &&
              props.animationsActive &&
              "motion-safe:transition-opacity motion-safe:duration-(--panel-animation-duration) motion-safe:ease-out",
            props.rightPanelOpen
              ? "pointer-events-auto opacity-100"
              : "pointer-events-none absolute right-full mr-1 opacity-0",
          )}
          inert={!props.rightPanelOpen}
        >
          <RightPanelMaximizeControl
            maximized={props.maximized}
            onToggle={props.onToggleMaximized}
            shortcutLabel={props.maximizeShortcutLabel}
          />
        </span>
      ) : null}
      <div className="pointer-events-auto flex h-full items-center">{props.children}</div>
    </div>
  );
}
