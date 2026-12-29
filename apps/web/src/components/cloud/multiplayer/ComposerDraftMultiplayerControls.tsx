import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isClosedWorkstreamStatus } from "@t3tools/client-runtime/workstreams";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, Var } from "gt-react";
import { EyeIcon, GlobeIcon, LayersIcon, LockIcon } from "lucide-react";
import { use } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import type { DockyardContext } from "~/lib/dockyardApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { environmentServerConfigsAtom } from "~/state/server";
import { HiddenThreadContext } from "../../chat/backgroundThread";
import { ComposerControl } from "../../chat/ComposerControl";
import { useComposerMenuProps } from "../../chat/composerEventScope";
import { useComposerMenuState } from "../../chat/useComposerMenuState";
import { ComposerContextLabel } from "../../ComposerContextLabel";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../../ui/menu";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import {
  DEFAULT_THREAD_ACCESS_MODE,
  type ThreadAccessMode,
  type WorkstreamThreadDefaults,
} from "./multiplayerApi";
import {
  clearPendingDraftWorkstream,
  setPendingDraftAccessMode,
  setPendingDraftWorkstream,
  usePendingDraftAccessMode,
  usePendingDraftWorkstream,
  useWorkstreams,
} from "./multiplayerLiveStore";
import {
  resolveLaunchRuntimeMode,
  resolveWorkstreamDefaultModelSelection,
} from "./threadLaunchTarget";
import { WorkstreamAvatar } from "./WorkstreamAvatar";

/** Applies a workstream's default thread settings onto an existing draft thread. */
export function applyWorkstreamThreadDefaultsToDraft(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftId?: DraftId | null | undefined;
  readonly threadDefaults: WorkstreamThreadDefaults | null | undefined;
}): void {
  const { environmentId, threadId, draftId, threadDefaults } = input;
  setPendingDraftAccessMode(threadId, threadDefaults?.accessMode ?? DEFAULT_THREAD_ACCESS_MODE);
  if (!threadDefaults) return;

  const target = draftId ?? scopeThreadRef(environmentId, threadId);
  const store = useComposerDraftStore.getState();

  if (
    threadDefaults.envMode !== undefined ||
    threadDefaults.baseBranch !== undefined ||
    threadDefaults.startFromOrigin !== undefined
  ) {
    store.setDraftThreadContext(target, {
      ...(threadDefaults.envMode !== undefined ? { envMode: threadDefaults.envMode } : {}),
      ...(threadDefaults.baseBranch !== undefined ? { branch: threadDefaults.baseBranch } : {}),
      ...(threadDefaults.startFromOrigin !== undefined
        ? { startFromOrigin: threadDefaults.startFromOrigin }
        : {}),
    });
  }

  if (threadDefaults.runtimeMode !== undefined) {
    const serverConfig = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
    store.setRuntimeMode(target, resolveLaunchRuntimeMode(serverConfig, threadDefaults));
  }

  if (threadDefaults.modelSelection !== undefined) {
    const providers =
      appAtomRegistry.get(environmentPresentations.providersByEnvironmentAtom).get(environmentId) ??
      [];
    const resolved = resolveWorkstreamDefaultModelSelection(providers, threadDefaults);
    if (resolved) {
      store.setModelSelection(target, resolved, { replaceOptions: true });
    }
  }
}

function DraftWorkstreamControl({
  environmentId,
  threadId,
  draftId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftId?: DraftId | null | undefined;
}) {
  const gt = useGT();
  const pendingWorkstream = usePendingDraftWorkstream(threadId);
  const workstreams = useWorkstreams();
  const visibleWorkstreams = workstreams.filter((item) => !isClosedWorkstreamStatus(item.status));
  const composerMenuProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(use(HiddenThreadContext));

  const selectedWorkstream = pendingWorkstream
    ? (visibleWorkstreams.find((item) => item.id === pendingWorkstream.id) ?? null)
    : null;
  const selectedLabel = pendingWorkstream?.title ?? gt`Workstream`;
  const triggerAriaLabel = pendingWorkstream
    ? gt`Workstream: ${{ title: pendingWorkstream.title }}`
    : gt`Select workstream`;

  const handleSelectWorkstream = (value: string) => {
    if (!value) {
      clearPendingDraftWorkstream(threadId);
      return;
    }
    const matched = visibleWorkstreams.find((item) => item.id === value);
    if (matched) {
      setPendingDraftWorkstream(threadId, { id: matched.id, title: matched.title });
      applyWorkstreamThreadDefaultsToDraft({
        environmentId,
        threadId,
        draftId,
        threadDefaults: matched.threadDefaults,
      });
    }
  };

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                size="xs"
                className="min-w-0 shrink-0"
                aria-label={triggerAriaLabel}
                data-composer-context-control
                data-draft-workstream-trigger="true"
              />
            }
          />
        }
        label={
          pendingWorkstream ? (
            <T>
              Workstream: <Var>{pendingWorkstream.title}</Var>
            </T>
          ) : (
            <T>Select workstream</T>
          )
        }
      >
        {pendingWorkstream ? (
          <WorkstreamAvatar
            workstream={selectedWorkstream ?? pendingWorkstream}
            size={14}
            className="size-3.5"
          />
        ) : (
          <LayersIcon aria-hidden="true" className="size-3 shrink-0" />
        )}
        <ComposerContextLabel>
          <span dir="auto">{selectedLabel}</span>
        </ComposerContextLabel>
      </SharedTooltipTrigger>
      <MenuPopup side="top" align="end" {...composerMenuProps}>
        <MenuGroup>
          <MenuGroupLabel>
            <T>Workstream</T>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={pendingWorkstream?.id ?? ""}
            onValueChange={handleSelectWorkstream}
          >
            <MenuRadioItem value="" closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                <LayersIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate">
                  <T>None</T>
                </span>
              </span>
            </MenuRadioItem>
            {visibleWorkstreams.length === 0 ? (
              <MenuItem disabled>
                <span className="text-muted-foreground text-xs">
                  <T>No active workstreams</T>
                </span>
              </MenuItem>
            ) : (
              visibleWorkstreams.map((workstream) => (
                <MenuRadioItem key={workstream.id} value={workstream.id} closeOnClick>
                  <span className="flex w-full min-w-0 items-center gap-2">
                    <WorkstreamAvatar workstream={workstream} size={16} className="size-4" />
                    <span className="min-w-0 flex-1 truncate" dir="auto">
                      {workstream.title}
                    </span>
                    {workstream.teamSlug ? (
                      <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                        @{workstream.teamSlug}
                      </span>
                    ) : null}
                  </span>
                </MenuRadioItem>
              ))
            )}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

function DraftAccessModeControl({
  context,
  threadId,
}: {
  readonly context: DockyardContext;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const accessMode = usePendingDraftAccessMode(threadId);
  const composerMenuProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(use(HiddenThreadContext));

  const label =
    accessMode === "org_collaborate"
      ? gt`Org: Suggest`
      : accessMode === "org_view"
        ? gt`Org: View`
        : gt`Private`;
  const Icon =
    accessMode === "org_collaborate" ? GlobeIcon : accessMode === "org_view" ? EyeIcon : LockIcon;

  const options = [
    {
      mode: "org_collaborate" as const,
      icon: GlobeIcon,
      title: gt`Org: Suggest`,
      description: gt`Everyone in ${{ org: context.activeOrg.name }} can watch and suggest prompts`,
    },
    {
      mode: "org_view" as const,
      icon: EyeIcon,
      title: gt`Org: View only`,
      description: gt`Everyone in ${{ org: context.activeOrg.name }} can view`,
    },
    {
      mode: "private" as const,
      icon: LockIcon,
      title: gt`Private`,
      description: gt`Only you and invited people or teams`,
    },
  ] as const;

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                size="xs"
                className="min-w-0 shrink-0"
                aria-label={gt`Visibility: ${{ label }}`}
                data-composer-context-control
                data-draft-access-trigger="true"
              />
            }
          />
        }
        label={
          <T>
            Thread visibility: <Var>{label}</Var>
          </T>
        }
      >
        <Icon aria-hidden="true" className="size-3 shrink-0" />
        <ComposerContextLabel>{label}</ComposerContextLabel>
      </SharedTooltipTrigger>
      <MenuPopup
        side="top"
        align="end"
        className="w-[min(19rem,calc(100vw-2rem))]"
        {...composerMenuProps}
      >
        <MenuGroup>
          <MenuGroupLabel>
            <T>Thread visibility</T>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={accessMode}
            onValueChange={(value) =>
              setPendingDraftAccessMode(threadId, value as ThreadAccessMode)
            }
          >
            {options.map((option) => {
              const OptionIcon = option.icon;
              return (
                <MenuRadioItem key={option.mode} value={option.mode} closeOnClick>
                  <span className="flex min-w-0 items-start gap-2">
                    <OptionIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <span className="flex min-w-0 flex-col">
                      <span className="font-medium text-foreground text-xs">{option.title}</span>
                      <span className="text-2xs text-muted-foreground">{option.description}</span>
                    </span>
                  </span>
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

export function ComposerDraftMultiplayerControls({
  environmentId,
  threadId,
  draftId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftId?: DraftId | null | undefined;
}) {
  const context = useDockyardContext();
  if (!context) return null;
  return (
    <>
      <DraftWorkstreamControl environmentId={environmentId} threadId={threadId} draftId={draftId} />
      <DraftAccessModeControl context={context} threadId={threadId} />
    </>
  );
}
