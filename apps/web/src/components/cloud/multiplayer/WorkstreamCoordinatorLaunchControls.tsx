import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { EnvironmentMachineIcon } from "../../EnvironmentMachineIcon";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../ui/select";

export interface CoordinatorEnvironmentChoice {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly isPrimary: boolean;
}

/**
 * Manages the target environment (local desktop, Dockyard Cloud, or another connected machine)
 * for starting or taking over a workstream coordinator.
 */
export function useCoordinatorEnvironmentSelection(options?: {
  readonly preferredEnvironmentId?: EnvironmentId | null;
}) {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const connectedChoices: Array<CoordinatorEnvironmentChoice> = environments
    .filter((env) => env.connection.phase === "connected")
    .map((env) => ({
      environmentId: env.environmentId,
      label: env.label,
      machine: resolveEnvironmentMachineKind(env.serverConfig ?? null),
      isPrimary: env.environmentId === primaryEnvironmentId,
    }))
    .toSorted((a, b) => {
      // Cloud environments first so remote independent coordinators are immediately discoverable,
      // followed by the primary environment, then alphabetical.
      if ((a.machine === "cloud") !== (b.machine === "cloud")) {
        return a.machine === "cloud" ? -1 : 1;
      }
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label);
    });

  const [manualEnvironmentId, setManualEnvironmentId] = useState<EnvironmentId | null>(null);

  const fallbackEnvironmentId =
    (options?.preferredEnvironmentId &&
    connectedChoices.some((env) => env.environmentId === options.preferredEnvironmentId)
      ? options.preferredEnvironmentId
      : null) ??
    connectedChoices[0]?.environmentId ??
    null;

  const selectedEnvironmentId =
    manualEnvironmentId && connectedChoices.some((env) => env.environmentId === manualEnvironmentId)
      ? manualEnvironmentId
      : fallbackEnvironmentId;

  const selectedEnvironment =
    connectedChoices.find((env) => env.environmentId === selectedEnvironmentId) ?? null;

  return {
    environments: connectedChoices,
    selectedEnvironmentId,
    selectedEnvironment,
    setSelectedEnvironmentId: (environmentId: EnvironmentId) =>
      setManualEnvironmentId(environmentId),
  };
}

export function WorkstreamCoordinatorEnvironmentSelect({
  selection,
  disabled = false,
}: {
  readonly selection: ReturnType<typeof useCoordinatorEnvironmentSelection>;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const { environments, selectedEnvironmentId, selectedEnvironment, setSelectedEnvironmentId } =
    selection;

  if (environments.length < 2) return null;

  const envItems = environments.map((env) => ({
    value: env.environmentId,
    label: env.label,
  }));

  return (
    <Select
      value={selectedEnvironmentId ?? ""}
      onValueChange={(value) => {
        if (value) setSelectedEnvironmentId(value as EnvironmentId);
      }}
      items={envItems}
      disabled={disabled}
    >
      <SelectTrigger
        size="sm"
        className="h-7 max-w-44"
        aria-label={gt`Run coordinator on`}
        data-workstream-coordinator-env-select="true"
      >
        <EnvironmentMachineIcon
          kind={selectedEnvironment?.machine ?? "server"}
          className="size-3 shrink-0"
        />
        <SelectValue placeholder={gt`Environment`} />
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        <SelectGroup>
          <SelectGroupLabel>
            <T>Run on</T>
          </SelectGroupLabel>
          {environments.map((env) => (
            <SelectItem key={env.environmentId} value={env.environmentId}>
              <span className="flex w-full min-w-0 items-center gap-1.5">
                <EnvironmentMachineIcon kind={env.machine} className="size-3 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{env.label}</span>
                {env.machine === "cloud" ? (
                  <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-3xs font-normal text-muted-foreground">
                    <T>Independent</T>
                  </span>
                ) : null}
              </span>
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
}
