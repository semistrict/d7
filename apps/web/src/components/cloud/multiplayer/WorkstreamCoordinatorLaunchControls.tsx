import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { T, useGT } from "gt-react";
import { useState } from "react";

import {
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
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

export interface CoordinatorModelChoice {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly label: string;
  readonly subLabel: string | null;
  readonly isDefault: boolean;
}

const DEFAULT_MODEL_VALUE = "__default__";

function modelChoiceKey(instanceId: ProviderInstanceId, model: string): string {
  return `${instanceId}::${model}`;
}

/**
 * Manages the target environment (local desktop, Dockyard Cloud, or another connected machine)
 * and model selection for starting or taking over a workstream persistent agent / coordinator.
 */
export function useCoordinatorLaunchSelection(options?: {
  readonly preferredEnvironmentId?: EnvironmentId | null;
}) {
  const { environments } = useEnvironments();
  const providersByEnv = useEnvironmentProviders();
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
      // Cloud environments first so remote independent minders are immediately discoverable,
      // followed by the primary environment, then alphabetical.
      if ((a.machine === "cloud") !== (b.machine === "cloud")) {
        return a.machine === "cloud" ? -1 : 1;
      }
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label);
    });

  const [manualEnvironmentId, setManualEnvironmentId] = useState<EnvironmentId | null>(null);
  const [manualModelKeyByEnv, setManualModelKeyByEnv] = useState<Readonly<Record<string, string>>>(
    {},
  );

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

  const selectedProviders =
    (selectedEnvironmentId ? providersByEnv.get(selectedEnvironmentId) : undefined) ?? [];

  const modelChoices: Array<CoordinatorModelChoice> = [];
  for (const provider of selectedProviders) {
    if (!provider.enabled || !provider.installed || provider.status === "error") continue;
    for (const model of provider.models) {
      modelChoices.push({
        key: modelChoiceKey(provider.instanceId, model.slug),
        instanceId: provider.instanceId,
        model: model.slug,
        label: model.shortName || model.name,
        subLabel: model.subProvider ?? provider.displayName ?? null,
        isDefault: model.isDefault === true,
      });
    }
  }

  const storedModelKey = selectedEnvironmentId
    ? (manualModelKeyByEnv[selectedEnvironmentId] ?? null)
    : null;
  const explicitModelChoice = storedModelKey
    ? (modelChoices.find((choice) => choice.key === storedModelKey) ?? null)
    : null;

  const selectedEnvironment =
    connectedChoices.find((env) => env.environmentId === selectedEnvironmentId) ?? null;

  const modelSelection: ModelSelection | null = explicitModelChoice
    ? {
        instanceId: explicitModelChoice.instanceId,
        model: explicitModelChoice.model,
      }
    : null;

  return {
    environments: connectedChoices,
    selectedEnvironmentId,
    selectedEnvironment,
    setSelectedEnvironmentId: (environmentId: EnvironmentId) =>
      setManualEnvironmentId(environmentId),
    models: modelChoices,
    selectedModelKey: explicitModelChoice?.key ?? DEFAULT_MODEL_VALUE,
    activeModel: explicitModelChoice,
    setSelectedModelKey: (key: string) => {
      if (!selectedEnvironmentId) return;
      setManualModelKeyByEnv((prev) => {
        if (key === DEFAULT_MODEL_VALUE) {
          const next = { ...prev };
          delete next[selectedEnvironmentId];
          return next;
        }
        return { ...prev, [selectedEnvironmentId]: key };
      });
    },
    modelSelection,
  };
}

export function WorkstreamCoordinatorLaunchControls({
  selection,
  disabled = false,
}: {
  readonly selection: ReturnType<typeof useCoordinatorLaunchSelection>;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const {
    environments,
    selectedEnvironmentId,
    selectedEnvironment,
    setSelectedEnvironmentId,
    models,
    selectedModelKey,
    setSelectedModelKey,
  } = selection;

  if (environments.length === 0) return null;

  const envItems = environments.map((env) => ({
    value: env.environmentId,
    label: env.label,
  }));

  const modelItems = [
    { value: DEFAULT_MODEL_VALUE, label: gt`Default` },
    ...models.map((model) => ({
      value: model.key,
      label: model.label,
    })),
  ];

  return (
    <div
      className="flex flex-wrap items-center gap-1.5"
      data-workstream-coordinator-launch-controls="true"
    >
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

      {models.length > 0 ? (
        <Select
          value={selectedModelKey}
          onValueChange={(value) => {
            if (value) setSelectedModelKey(value);
          }}
          items={modelItems}
          disabled={disabled}
        >
          <SelectTrigger
            size="sm"
            className="h-7 max-w-48"
            aria-label={gt`Coordinator model`}
            data-workstream-coordinator-model-select="true"
          >
            <SelectValue placeholder={gt`Model`} />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            <SelectGroup>
              <SelectGroupLabel>
                <T>Model</T>
              </SelectGroupLabel>
              <SelectItem value={DEFAULT_MODEL_VALUE}>
                <span className="flex w-full min-w-0 items-center justify-between gap-2">
                  <span className="min-w-0 truncate">
                    <T>Default</T>
                  </span>
                </span>
              </SelectItem>
              {models.map((model) => (
                <SelectItem key={model.key} value={model.key}>
                  <span className="flex w-full min-w-0 items-center justify-between gap-2">
                    <span className="min-w-0 truncate">{model.label}</span>
                    {model.subLabel ? (
                      <span className="shrink-0 text-3xs text-muted-foreground">
                        {model.subLabel}
                      </span>
                    ) : null}
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectPopup>
        </Select>
      ) : null}
    </div>
  );
}
