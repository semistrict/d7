import { ComposerSelectControl } from "./chat/ComposerControl";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { useAtomValue } from "@effect/atom-react";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PlusIcon, ScaleIcon } from "lucide-react";
import { Fragment, memo, useState } from "react";
import { T, useGT } from "gt-react";

import {
  handleHighlightedPinKeyDown,
  isPinnedSectionBoundary,
  useSetEnvironmentPinned,
} from "../hooks/useEnvironmentPin";
import { useOrderWhileOpen } from "../hooks/useOrderWhileOpen";
import type { AddProjectTarget } from "../hooks/useAddProjectTargets";
import { ADD_TO_MACHINE_LABEL_CLASS, type EnvironmentOption } from "./BranchToolbar.logic";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { ProjectPinButton } from "./ProjectPinButton";
import { useComposerMenuProps } from "./chat/composerEventScope";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectValue,
} from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { textDirection } from "~/textDirection";

interface BranchToolbarEnvironmentSelectorProps {
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  envLocked: boolean;
  environmentId: EnvironmentId;
  availableEnvironments: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  addTargets?: readonly AddProjectTarget[] | undefined;
  onAddToMachine?: ((environmentId: EnvironmentId | null) => void) | undefined;
}

// Action values cannot collide with server-minted environment IDs.
const AUTO_VALUE = "action:auto";
const ADD_MACHINE_VALUE = "action:add-machine";
const environmentValue = (id: EnvironmentId) => `env:${id}`;
const cloneTargetValue = (id: EnvironmentId) => `clone:${id}`;

export const BranchToolbarEnvironmentSelector = memo(function BranchToolbarEnvironmentSelector({
  autoEnvironmentLabel,
  onAutoEnvironment,
  envLocked,
  environmentId,
  availableEnvironments,
  onEnvironmentChange,
  addTargets,
  onAddToMachine,
}: BranchToolbarEnvironmentSelectorProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const composerFloatingLayerProps = useComposerMenuProps();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "composer.host");
  const pinShortcutLabel = shortcutLabelForCommand(keybindings, "thread.pin");
  const orderedEnvironments = useOrderWhileOpen(
    availableEnvironments,
    (env) => env.environmentId,
    open,
  );
  const activeEnvironment =
    availableEnvironments.find((env) => env.environmentId === environmentId) ?? null;
  const cloudAddTargets = (addTargets ?? []).filter((target) => target.machine === "cloud");
  const otherAddTargets = (addTargets ?? []).filter((target) => target.machine !== "cloud");
  const showAddOtherMachine =
    onAddToMachine !== undefined && (addTargets === undefined || otherAddTargets.length > 0);

  const environmentItems = [
    ...(onAutoEnvironment
      ? [{ value: AUTO_VALUE, label: autoEnvironmentLabel ?? gt`Auto balance` }]
      : []),
    ...orderedEnvironments.map((env) => ({
      value: environmentValue(env.environmentId),
      label: env.label,
    })),
    ...(onAddToMachine
      ? cloudAddTargets.map((target) => ({
          value: cloneTargetValue(target.environmentId),
          label: gt`Clone to ${{ machine: target.label }}`,
        }))
      : []),
    ...(showAddOtherMachine
      ? [{ value: ADD_MACHINE_VALUE, label: gt`Add to another machine` }]
      : []),
  ];

  // Match the xs control's height and padding: the composer strip has no min-height,
  // and its glass seam assumes that height even when this label is the only control.
  if (envLocked || (onEnvironmentChange === undefined && onAddToMachine === undefined)) {
    const lockedRow = (
      <span
        className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 border border-transparent px-1.75 font-normal text-muted-foreground/70 text-sm sm:h-6 sm:text-xs"
        data-composer-context-control
      >
        <EnvironmentMachineIcon
          kind={activeEnvironment?.machine ?? "server"}
          className="size-3 shrink-0"
        />
        <ComposerContextLabel>
          <span dir={activeEnvironment ? textDirection(activeEnvironment.label) : undefined}>
            {activeEnvironment?.label ?? gt`Run on`}
          </span>
        </ComposerContextLabel>
      </span>
    );
    const lockedTooltip =
      activeEnvironment?.machine === "cloud"
        ? gt`${{ label: activeEnvironment.label }} · Runs independently in Dockyard Cloud`
        : (activeEnvironment?.label ?? gt`Run on`);
    return <SharedTooltipTrigger render={lockedRow} label={lockedTooltip} />;
  }

  const triggerLabel = autoEnvironmentLabel ?? activeEnvironment?.label;
  return (
    <Select
      modal={false}
      open={open}
      onOpenChange={setOpen}
      value={autoEnvironmentLabel ? AUTO_VALUE : environmentValue(environmentId)}
      onValueChange={(value) => {
        if (value === ADD_MACHINE_VALUE) {
          onAddToMachine?.(otherAddTargets[0]?.environmentId ?? null);
        } else if (value?.startsWith("clone:")) {
          onAddToMachine?.(value.slice(6) as EnvironmentId);
        } else if (value === AUTO_VALUE) {
          onAutoEnvironment?.();
        } else if (value?.startsWith("env:")) {
          onEnvironmentChange?.(value.slice(4) as EnvironmentId);
        }
      }}
      items={environmentItems}
    >
      <SharedTooltipTrigger
        render={
          <ComposerSelectControl
            size="xs"
            className="min-w-0 max-w-full"
            aria-label={gt`Run on`}
            data-composer-shortcut="composer.host"
            data-composer-context-control
          />
        }
        label={
          <>
            {autoEnvironmentLabel ?? activeEnvironment?.label ?? gt`Run on`}
            {!autoEnvironmentLabel && activeEnvironment?.machine === "cloud"
              ? ` · ${gt`Runs independently in Dockyard Cloud`}`
              : null}
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        {autoEnvironmentLabel ? (
          <ScaleIcon className="size-3 shrink-0" aria-hidden="true" />
        ) : (
          <EnvironmentMachineIcon
            kind={activeEnvironment?.machine ?? "server"}
            className="size-3 shrink-0"
          />
        )}
        <ComposerContextLabel>
          <span dir={triggerLabel ? textDirection(triggerLabel) : undefined}>
            <SelectValue />
          </span>
        </ComposerContextLabel>
      </SharedTooltipTrigger>
      <SelectPopup
        alignItemWithTrigger={false}
        onKeyDown={(event) =>
          handleHighlightedPinKeyDown(
            event,
            keybindings,
            orderedEnvironments,
            (env) => env.environmentId,
            (env) => setEnvironmentPinned(env.environmentId, !env.pinned),
          )
        }
        {...composerFloatingLayerProps}
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T>Run on</T>
          </SelectGroupLabel>
          {onAutoEnvironment && (
            <SelectItem
              value={AUTO_VALUE}
              onClick={() => {
                if (autoEnvironmentLabel) onAutoEnvironment?.();
              }}
            >
              <span className="inline-flex items-center gap-1.5">
                <ScaleIcon className="size-3" aria-hidden="true" />
                {autoEnvironmentLabel ?? gt`Auto balance`}
              </span>
            </SelectItem>
          )}
          {orderedEnvironments.map((env, index) => {
            const showPinnedBreak = isPinnedSectionBoundary(
              orderedEnvironments,
              index,
              (candidate) => candidate.pinned === true,
            );
            return (
              <Fragment key={env.environmentId}>
                {showPinnedBreak ? <SelectSeparator /> : null}
                <SelectItem
                  value={environmentValue(env.environmentId)}
                  data-pin-item-id={env.environmentId}
                  disabled={
                    onEnvironmentChange === undefined && env.environmentId !== environmentId
                  }
                >
                  <span className="flex w-full min-w-0 items-center gap-1.5">
                    <EnvironmentMachineIcon
                      kind={env.machine}
                      className={
                        env.online === false ? "size-3 shrink-0 opacity-60" : "size-3 shrink-0"
                      }
                    />
                    <span
                      className={
                        env.online === false
                          ? "min-w-0 flex-1 truncate opacity-60"
                          : "min-w-0 flex-1 truncate"
                      }
                      dir={textDirection(env.label)}
                    >
                      {env.label}
                    </span>
                    {env.online === false ? (
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        <T context="connection status">Offline</T>
                      </span>
                    ) : env.machine === "cloud" ? (
                      <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-3xs font-normal text-muted-foreground">
                        <T>Independent</T>
                      </span>
                    ) : null}
                    <ProjectPinButton
                      name={env.label}
                      pinned={env.pinned === true}
                      shortcutLabel={pinShortcutLabel}
                      onToggle={() => setEnvironmentPinned(env.environmentId, !env.pinned)}
                    />
                  </span>
                </SelectItem>
              </Fragment>
            );
          })}
          {onAddToMachine
            ? cloudAddTargets.map((target) => (
                <SelectItem
                  key={target.environmentId}
                  value={cloneTargetValue(target.environmentId)}
                >
                  <span className="flex w-full min-w-0 items-center gap-1.5">
                    <EnvironmentMachineIcon kind="cloud" className="size-3 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">
                      {gt`Clone to ${{ machine: target.label }}`}
                    </span>
                  </span>
                </SelectItem>
              ))
            : null}
          {showAddOtherMachine ? (
            <SelectItem value={ADD_MACHINE_VALUE}>
              <span className={ADD_TO_MACHINE_LABEL_CLASS}>
                <PlusIcon aria-hidden="true" className="size-3" />
                <T>Add to another machine</T>
              </span>
            </SelectItem>
          ) : null}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
});
