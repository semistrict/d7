import { formatWorkstreamMarkdownLink } from "@t3tools/client-runtime/dockyard-references";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_THREAD_ACCESS_MODE,
  sanitizeWorkstreamThreadDefaults,
  type ThreadAccessMode,
  type WorkstreamSummary,
  type WorkstreamThreadDefaults,
  type WorkstreamThreadEnvMode,
  type WorkstreamThreadRuntimeMode,
} from "@t3tools/client-runtime/workstreams";
import { T, useGT } from "gt-react";
import { RotateCcwIcon } from "lucide-react";
import { useState, type FormEvent } from "react";

import { environmentPresentations } from "~/state/presentation";
import { Button } from "../../ui/button";
import { CheckboxMark } from "../../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { updateWorkstream } from "./multiplayerApi";
import { applyWorkstreamUpserted } from "./multiplayerLiveStore";

const INHERIT_VALUE = "__inherit__";
const MODEL_KEY_SEPARATOR = "\u0000";

function encodeModelKey(instanceId: string, model: string): string {
  return `${instanceId}${MODEL_KEY_SEPARATOR}${model}`;
}

function decodeModelKey(
  value: string,
): { readonly instanceId: string; readonly model: string } | null {
  if (!value || value === INHERIT_VALUE) return null;
  const separatorIndex = value.indexOf(MODEL_KEY_SEPARATOR);
  if (separatorIndex <= 0) return null;
  const instanceId = value.slice(0, separatorIndex);
  const model = value.slice(separatorIndex + 1);
  return instanceId && model ? { instanceId, model } : null;
}

export function hasCustomWorkstreamThreadDefaults(
  defaults: WorkstreamThreadDefaults | null | undefined,
): boolean {
  if (!defaults) return false;
  return (
    (defaults.accessMode !== undefined && defaults.accessMode !== DEFAULT_THREAD_ACCESS_MODE) ||
    defaults.envMode !== undefined ||
    defaults.runtimeMode !== undefined ||
    defaults.modelSelection !== undefined ||
    Boolean(defaults.baseBranch?.trim()) ||
    defaults.startFromOrigin !== undefined
  );
}

function WorkstreamThreadDefaultsForm({
  workstream,
  environmentId,
  onClose,
}: {
  readonly workstream: WorkstreamSummary;
  readonly environmentId: EnvironmentId | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const initial = workstream.threadDefaults ?? null;
  const providersByEnv = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const providers = environmentId ? (providersByEnv.get(environmentId) ?? []) : [];

  const modelChoices: Array<{
    readonly key: string;
    readonly label: string;
    readonly effortOptions: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  }> = [];
  for (const provider of providers) {
    if (provider.status === "disabled") continue;
    const providerLabel = provider.displayName || provider.instanceId;
    for (const model of provider.models) {
      const effortDescriptor = model.capabilities?.optionDescriptors?.find(
        (descriptor) => descriptor.id === "reasoningEffort" && descriptor.type === "select",
      );
      const effortOptions =
        effortDescriptor && effortDescriptor.type === "select"
          ? effortDescriptor.options.map((option) => ({
              value: option.id,
              label: option.label,
            }))
          : [];
      modelChoices.push({
        key: encodeModelKey(provider.instanceId, model.slug),
        label: `${model.name || model.slug} · ${providerLabel}`,
        effortOptions,
      });
    }
  }

  const initialModelKey = initial?.modelSelection
    ? encodeModelKey(initial.modelSelection.instanceId, initial.modelSelection.model)
    : INHERIT_VALUE;

  const [accessMode, setAccessMode] = useState<ThreadAccessMode>(
    initial?.accessMode ?? DEFAULT_THREAD_ACCESS_MODE,
  );
  const [envMode, setEnvMode] = useState<string>(initial?.envMode ?? INHERIT_VALUE);
  const [runtimeMode, setRuntimeMode] = useState<string>(initial?.runtimeMode ?? INHERIT_VALUE);
  const [modelKey, setModelKey] = useState<string>(initialModelKey);
  const [effort, setEffort] = useState<string>(initial?.modelSelection?.effort ?? INHERIT_VALUE);
  const [baseBranch, setBaseBranch] = useState<string>(initial?.baseBranch ?? "");
  const [startFromOrigin, setStartFromOrigin] = useState<boolean>(
    initial?.startFromOrigin === true,
  );
  const [saving, setSaving] = useState(false);

  const selectedModelChoice = modelChoices.find((choice) => choice.key === modelKey) ?? null;
  const fallbackModelLabel =
    modelKey !== INHERIT_VALUE && !selectedModelChoice && initial?.modelSelection
      ? `${initial.modelSelection.model} · ${initial.modelSelection.instanceId}`
      : null;

  const canReset =
    accessMode !== DEFAULT_THREAD_ACCESS_MODE ||
    envMode !== INHERIT_VALUE ||
    runtimeMode !== INHERIT_VALUE ||
    modelKey !== INHERIT_VALUE ||
    baseBranch.trim().length > 0 ||
    startFromOrigin;

  const handleReset = () => {
    setAccessMode(DEFAULT_THREAD_ACCESS_MODE);
    setEnvMode(INHERIT_VALUE);
    setRuntimeMode(INHERIT_VALUE);
    setModelKey(INHERIT_VALUE);
    setEffort(INHERIT_VALUE);
    setBaseBranch("");
    setStartFromOrigin(false);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const decodedModel = decodeModelKey(modelKey);
    const nextDefaults = sanitizeWorkstreamThreadDefaults({
      ...(accessMode !== DEFAULT_THREAD_ACCESS_MODE ? { accessMode } : {}),
      ...(envMode !== INHERIT_VALUE ? { envMode: envMode as WorkstreamThreadEnvMode } : {}),
      ...(runtimeMode !== INHERIT_VALUE
        ? { runtimeMode: runtimeMode as WorkstreamThreadRuntimeMode }
        : {}),
      ...(decodedModel
        ? {
            modelSelection: {
              instanceId: decodedModel.instanceId,
              model: decodedModel.model,
              ...(effort !== INHERIT_VALUE ? { effort } : {}),
            },
          }
        : {}),
      ...(envMode !== "local" && baseBranch.trim().length > 0
        ? { baseBranch: baseBranch.trim() }
        : {}),
      ...(envMode !== "local" && startFromOrigin ? { startFromOrigin: true } : {}),
    });

    setSaving(true);
    const result = await updateWorkstream(workstream.id, { threadDefaults: nextDefaults });
    setSaving(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not save thread defaults`,
        description: result.error,
        data: {
          about: formatWorkstreamMarkdownLink({
            workstreamId: workstream.id,
            title: workstream.title,
          }),
        },
      });
      return;
    }
    applyWorkstreamUpserted(result.data.workstream);
    onClose();
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col">
      <DialogHeader>
        <DialogTitle>
          <T>Thread defaults</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Used when starting new threads or running tasks in this workstream. Leave a field on
            Project default to inherit your normal settings.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-1.5">
            <Label>
              <T>Visibility</T>
            </Label>
            <Select
              value={accessMode}
              onValueChange={(value) => {
                if (value) setAccessMode(value as ThreadAccessMode);
              }}
            >
              <SelectTrigger size="sm">
                <SelectValue>
                  {accessMode === "org_collaborate" ? (
                    <T>Org: Suggest (default)</T>
                  ) : accessMode === "org_view" ? (
                    <T>Org: View only</T>
                  ) : (
                    <T>Private</T>
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="org_collaborate">
                  <T>Org: Suggest (default)</T>
                </SelectItem>
                <SelectItem value="org_view">
                  <T>Org: View only</T>
                </SelectItem>
                <SelectItem value="private">
                  <T>Private</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label>
                <T>Workspace</T>
              </Label>
              <Select
                value={envMode}
                onValueChange={(value) => {
                  if (value) setEnvMode(value);
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {envMode === "local" ? (
                      <T>Current checkout</T>
                    ) : envMode === "worktree" ? (
                      <T>New worktree</T>
                    ) : (
                      <T>Project default</T>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={INHERIT_VALUE}>
                    <T>Project default</T>
                  </SelectItem>
                  <SelectItem value="worktree">
                    <T>New worktree</T>
                  </SelectItem>
                  <SelectItem value="local">
                    <T>Current checkout</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>
                <T>Permissions</T>
              </Label>
              <Select
                value={runtimeMode}
                onValueChange={(value) => {
                  if (value) setRuntimeMode(value);
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {runtimeMode === "full-access" ? (
                      <T>Full access</T>
                    ) : runtimeMode === "auto-accept-edits" ? (
                      <T>Auto-accept edits</T>
                    ) : runtimeMode === "approval-required" ? (
                      <T>Supervised</T>
                    ) : (
                      <T>Project default</T>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={INHERIT_VALUE}>
                    <T>Project default</T>
                  </SelectItem>
                  <SelectItem value="full-access">
                    <T>Full access</T>
                  </SelectItem>
                  <SelectItem value="auto-accept-edits">
                    <T>Auto-accept edits</T>
                  </SelectItem>
                  <SelectItem value="approval-required">
                    <T>Supervised</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>
              <T>Model</T>
            </Label>
            <Select
              value={modelKey}
              onValueChange={(value) => {
                if (!value) return;
                setModelKey(value);
                setEffort(INHERIT_VALUE);
              }}
            >
              <SelectTrigger size="sm">
                <SelectValue>
                  {selectedModelChoice?.label ?? fallbackModelLabel ?? <T>Project default</T>}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={INHERIT_VALUE}>
                  <T>Project default</T>
                </SelectItem>
                {fallbackModelLabel ? (
                  <SelectItem value={modelKey}>{fallbackModelLabel}</SelectItem>
                ) : null}
                {modelChoices.map((choice) => (
                  <SelectItem key={choice.key} value={choice.key}>
                    {choice.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>

          {selectedModelChoice && selectedModelChoice.effortOptions.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <Label>
                <T>Reasoning effort</T>
              </Label>
              <Select
                value={effort}
                onValueChange={(value) => {
                  if (value) setEffort(value);
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {selectedModelChoice.effortOptions.find((opt) => opt.value === effort)
                      ?.label ?? <T>Model default</T>}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={INHERIT_VALUE}>
                    <T>Model default</T>
                  </SelectItem>
                  {selectedModelChoice.effortOptions.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          {envMode !== "local" ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-1.5">
                <Label>
                  <T>Base branch</T>
                </Label>
                <Input
                  size="sm"
                  dir="ltr"
                  placeholder={gt`Optional (e.g. main)`}
                  value={baseBranch}
                  onChange={(event) => setBaseBranch(event.target.value)}
                />
              </div>
              <button
                type="button"
                onClick={() => setStartFromOrigin((value) => !value)}
                className="inline-flex w-fit cursor-pointer items-center gap-2 text-xs text-foreground"
              >
                <CheckboxMark checked={startFromOrigin} />
                <span>
                  <T>Start new worktrees from origin</T>
                </span>
              </button>
            </div>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter className="sm:justify-between">
        <div>
          {canReset ? (
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={handleReset}>
              <RotateCcwIcon />
              <T>Reset</T>
            </Button>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" size="sm" disabled={saving} aria-busy={saving}>
            {saving ? <Spinner size="xs" /> : null}
            <T>Save defaults</T>
          </Button>
        </div>
      </DialogFooter>
    </form>
  );
}

export function WorkstreamThreadDefaultsDialog({
  open,
  workstream,
  environmentId,
  onClose,
}: {
  readonly open: boolean;
  readonly workstream: WorkstreamSummary;
  readonly environmentId: EnvironmentId | null;
  readonly onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(nextOpen) => (!nextOpen ? onClose() : undefined)}>
      <DialogPopup className="max-w-md" data-workstream-thread-defaults-dialog="true">
        {open ? (
          <WorkstreamThreadDefaultsForm
            key={`${workstream.id}:${JSON.stringify(workstream.threadDefaults ?? null)}`}
            workstream={workstream}
            environmentId={environmentId}
            onClose={onClose}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
