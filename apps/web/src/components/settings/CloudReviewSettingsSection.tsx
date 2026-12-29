import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { reconcileCloudAndLocalProjects } from "@t3tools/client-runtime/cloud-projects";
import {
  defaultReviewerToModelSelection,
  modelSelectionToDefaultReviewer,
} from "@t3tools/client-runtime/cloud-reviews";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { cloudProjectRepoInfoFromIdentity } from "@t3tools/contracts/cloudProjects";
import {
  DEFAULT_CLOUD_REVIEWER,
  type CloudReviewDefaultReviewer,
  type CloudReviewSettingsResult,
} from "@t3tools/contracts/cloudReviews";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useMergedSettings } from "../../hooks/useSettings";
import { useSupportsServerCloudReviews } from "../../hooks/useThreadCloudReviews";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { useDockyardContext } from "../cloud/DockyardOrgSwitcher";
import {
  getCloudReviewSettings,
  updateCloudReviewSettings,
} from "../cloud/multiplayer/multiplayerApi";
import { useCloudProjects } from "../cloud/multiplayer/multiplayerLiveStore";
import { toastManager } from "../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";

const IDLE_REVIEW_SETTINGS_ATOM = Atom.make(
  AsyncResult.initial<CloudReviewSettingsResult, never>(),
).pipe(Atom.withLabel("cloud-review-settings:idle"));

const ALWAYS_FALSE_ATOM = Atom.make(false).pipe(
  Atom.withLabel("cloud-review-settings:no-permission"),
);

export function DefaultReviewerPicker({
  environmentId,
  localProjectId = null,
  reviewer,
  disabled = false,
  settingLabel,
  onChange,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly localProjectId?: ProjectId | null | undefined;
  readonly reviewer: CloudReviewDefaultReviewer;
  readonly disabled?: boolean | undefined;
  readonly settingLabel: string;
  readonly onChange: (next: CloudReviewDefaultReviewer) => void;
}) {
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const representative =
    (environmentId
      ? environments.find((environment) => environment.environmentId === environmentId)
      : undefined) ??
    environments.find(
      (environment) =>
        environment.connection.phase === "connected" && environment.serverConfig !== null,
    ) ??
    environments[0];
  const mergedSettings = useMergedSettings(
    representative?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, mergedSettings, localProjectId);
  const selection = defaultReviewerToModelSelection(reviewer);
  const modelOptions = getCustomModelOptionsByInstance(
    mergedSettings,
    providers,
    selection.instanceId,
    selection.model,
    { keepHiddenSelection: true },
  );
  const activeEntry = entries.find((entry) => entry.instanceId === selection.instanceId) ?? null;

  if (entries.length === 0) {
    return (
      <span className="font-mono text-xs text-muted-foreground" dir="ltr">
        {reviewer.providerInstanceId} / {reviewer.model}
      </span>
    );
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
      <ProviderModelPicker
        environmentId={representative?.environmentId ?? null}
        activeInstanceId={selection.instanceId}
        model={selection.model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={modelOptions}
        disabled={disabled}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        settingLabel={settingLabel}
        {...(!activeEntry
          ? { triggerLabel: `${reviewer.providerInstanceId} / ${reviewer.model}` }
          : {})}
        {...(representative
          ? {
              onOpenProviderSetup: (instanceId) => {
                void navigate({
                  to: "/settings/providers",
                  search: { environmentId: representative.environmentId, instanceId },
                });
              },
            }
          : {})}
        onInstanceModelChange={(instanceId, model) =>
          onChange(
            modelSelectionToDefaultReviewer(pickModelSelection(selection, instanceId, model)),
          )
        }
      />
      {activeEntry ? (
        <TraitsPicker
          provider={activeEntry.driverKind}
          instanceId={selection.instanceId}
          models={activeEntry.models}
          model={selection.model}
          modelOptions={selection.options ?? []}
          disabled={disabled}
          closeOnClick={false}
          allowPromptInjectedEffort={false}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(nextOptions) =>
            onChange(
              modelSelectionToDefaultReviewer(
                createModelSelection(selection.instanceId, selection.model, nextOptions),
              ),
            )
          }
        />
      ) : null}
    </div>
  );
}

export function CloudReviewDefaultReviewerRow() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const { scope, target, connectedEnvironments } = useSettingsScope();
  const dockyardContext = useDockyardContext();
  const cloudProjects = useCloudProjects();

  const representative = target
    ? (connectedEnvironments.find(
        (environment) => environment.environmentId === target.environmentId,
      ) ?? connectedEnvironments[0])
    : connectedEnvironments[0];
  const environmentId = representative?.environmentId ?? null;
  const serverSupported = useSupportsServerCloudReviews(environmentId);
  const useDirectCloud = dockyardContext !== null;

  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const members = isProjectScope ? scope.members : [];
  const primaryMember =
    scope.kind === "checkout" ? scope.checkout : isProjectScope ? (members[0] ?? null) : null;
  const linkedCloudProject =
    isProjectScope && dockyardContext
      ? (members
          .map((member) => reconcileCloudAndLocalProjects(cloudProjects, members).forLocal(member))
          .find((project) => project !== null) ?? null)
      : null;
  const repoInfo = primaryMember
    ? cloudProjectRepoInfoFromIdentity(primaryMember.repositoryIdentity)
    : null;
  const projectRepo =
    linkedCloudProject?.remoteUrl ??
    linkedCloudProject?.repoFullName ??
    repoInfo?.remoteUrl ??
    repoInfo?.repoFullName ??
    repoInfo?.repoCanonicalKey ??
    null;
  const localProjectId = primaryMember?.id ?? null;
  const cloudProjectId = linkedCloudProject?.id ?? null;

  const rpcEnabled = !useDirectCloud && serverSupported && environmentId !== null;
  const rpcInput = isProjectScope
    ? {
        ...(localProjectId ? { localProjectId } : {}),
        ...(projectRepo ? { repo: projectRepo } : {}),
      }
    : {};
  const rpcAtom =
    rpcEnabled && environmentId
      ? serverEnvironment.cloudReviewSettings({ environmentId, input: rpcInput })
      : IDLE_REVIEW_SETTINGS_ATOM;
  const rpcResult = useAtomValue(rpcAtom);
  const refreshRpc = useAtomRefresh(rpcAtom);
  const serverCanOperate = useAtomValue(
    environmentId
      ? serverEnvironment.updateCloudReviewSettings.permissionAtom(environmentId)
      : ALWAYS_FALSE_ATOM,
  );
  const runServerUpdate = useAtomCommand(serverEnvironment.updateCloudReviewSettings, {
    label: "cloud review settings update",
    reportFailure: false,
  });

  const scopeKey = `${dockyardContext?.activeOrg.orgId ?? "local"}:${isProjectScope ? `${cloudProjectId ?? ""}:${localProjectId ?? ""}:${projectRepo ?? ""}` : "org"}`;
  const [directState, setDirectState] = useState<{
    readonly key: string;
    readonly reviewer: CloudReviewDefaultReviewer;
    readonly inherited: boolean;
    readonly loaded: boolean;
    readonly error: string | null;
    readonly resolvedProjectId: string | null;
  }>({
    key: "",
    reviewer: DEFAULT_CLOUD_REVIEWER,
    inherited: true,
    loaded: false,
    error: null,
    resolvedProjectId: null,
  });
  const [saving, setSaving] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads default reviewer setting from Dockyard 7 REST API when org or project scope changes
  useEffect(() => {
    if (!useDirectCloud) return;
    let cancelled = false;
    const requestTarget = isProjectScope
      ? {
          projectId: cloudProjectId,
          localProjectId,
          repo: projectRepo,
        }
      : undefined;
    void getCloudReviewSettings(requestTarget).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setDirectState({
          key: scopeKey,
          reviewer: res.data.defaultReviewer,
          inherited: res.data.inherited ?? true,
          loaded: true,
          error: null,
          resolvedProjectId: res.data.projectId ?? cloudProjectId,
        });
      } else {
        setDirectState({
          key: scopeKey,
          reviewer: DEFAULT_CLOUD_REVIEWER,
          inherited: true,
          loaded: true,
          error: res.error,
          resolvedProjectId: cloudProjectId,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [useDirectCloud, scopeKey, isProjectScope, cloudProjectId, localProjectId, projectRepo]);

  if (!useDirectCloud && !serverSupported) return null;

  const rpcData = rpcEnabled && AsyncResult.isSuccess(rpcResult) ? rpcResult.value : null;
  const rpcFailed = rpcEnabled && AsyncResult.isFailure(rpcResult);
  const directError = useDirectCloud && directState.key === scopeKey ? directState.error : null;
  const loaded = useDirectCloud
    ? directState.key === scopeKey && directState.loaded
    : rpcData !== null || rpcFailed;
  const reviewer = useDirectCloud
    ? directState.key === scopeKey
      ? directState.reviewer
      : DEFAULT_CLOUD_REVIEWER
    : (rpcData?.defaultReviewer ?? DEFAULT_CLOUD_REVIEWER);
  const inherited = useDirectCloud
    ? directState.key === scopeKey
      ? directState.inherited
      : true
    : (rpcData?.inherited ?? true);
  const resolvedProjectId = useDirectCloud
    ? directState.key === scopeKey
      ? directState.resolvedProjectId
      : cloudProjectId
    : (rpcData?.projectId ?? null);

  const canManageOrg = Boolean(
    dockyardContext &&
    (dockyardContext.activeOrg.isAdmin ||
      dockyardContext.activeOrg.permissions.includes("org:manage") ||
      dockyardContext.activeOrg.role.toLowerCase() === "admin" ||
      dockyardContext.activeOrg.role.toLowerCase() === "owner"),
  );
  const canManageProject = Boolean(
    dockyardContext &&
    (canManageOrg || dockyardContext.activeOrg.permissions.includes("projects:manage")),
  );
  const hasProjectTarget = Boolean(resolvedProjectId || cloudProjectId || projectRepo);
  const canEdit = useDirectCloud
    ? isProjectScope
      ? canManageProject && hasProjectTarget
      : canManageOrg
    : serverCanOperate && (!isProjectScope || hasProjectTarget);

  async function saveReviewer(next: CloudReviewDefaultReviewer | null) {
    setSaving(true);
    if (useDirectCloud) {
      const requestTarget = isProjectScope
        ? {
            projectId: resolvedProjectId ?? cloudProjectId,
            localProjectId,
            repo: projectRepo,
          }
        : undefined;
      const res = await updateCloudReviewSettings(next, requestTarget);
      setSaving(false);
      if (res.ok) {
        setDirectState({
          key: scopeKey,
          reviewer: res.data.defaultReviewer,
          inherited: res.data.inherited ?? next === null,
          loaded: true,
          error: null,
          resolvedProjectId: res.data.projectId ?? resolvedProjectId ?? cloudProjectId,
        });
      } else {
        toastManager.add({
          type: "error",
          title:
            next === null
              ? gt`Could not reset default review model`
              : gt`Could not save default review model`,
          description: res.error,
        });
      }
      return;
    }

    if (!environmentId) {
      setSaving(false);
      return;
    }
    const result = await runServerUpdate({
      environmentId,
      input: {
        defaultReviewer: next,
        ...(isProjectScope
          ? {
              ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
              ...(localProjectId ? { localProjectId } : {}),
              ...(projectRepo ? { repo: projectRepo } : {}),
            }
          : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      refreshRpc();
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          next === null
            ? gt`Could not reset default review model`
            : gt`Could not save default review model`,
        description: errorDisplayMessage(squashAtomCommandFailure(result), m),
      });
    }
  }

  const description = isProjectScope
    ? !hasProjectTarget
      ? gt`Link this project to a repository or Dockyard 7 project to override the organization default reviewer.`
      : inherited
        ? gt`Inheriting the organization default reviewer for code reviews in this project.`
        : gt`Project override for code reviews requested in this project.`
    : dockyardContext
      ? gt`Default agent and model for code reviews across ${{ org: dockyardContext.activeOrg.name }}. Projects can override it.`
      : gt`Default agent and model for code reviews. Projects can override it.`;

  return (
    <SettingsRow
      {...searchableSetting("default-reviewer")}
      description={description}
      resetAction={
        loaded && !rpcFailed && !directError && !inherited && canEdit ? (
          <SettingResetButton
            ariaLabel={
              isProjectScope
                ? gt`Reset project default review model to organization default`
                : gt`Reset default review model to default`
            }
            onClick={() => void saveReviewer(null)}
          />
        ) : null
      }
      control={
        !loaded ? (
          <span className="text-sm text-muted-foreground">
            <T>Loading…</T>
          </span>
        ) : rpcFailed ? (
          <span className="text-sm text-muted-foreground">
            <T>Sign in to Dockyard 7 or update this environment to configure review settings.</T>
          </span>
        ) : directError ? (
          <span className="text-sm text-muted-foreground">{directError}</span>
        ) : (
          <DefaultReviewerPicker
            environmentId={environmentId}
            localProjectId={localProjectId}
            reviewer={reviewer}
            disabled={saving || !canEdit}
            settingLabel={searchableSetting("default-reviewer").title}
            onChange={(next) => void saveReviewer(next)}
          />
        )
      }
    />
  );
}
