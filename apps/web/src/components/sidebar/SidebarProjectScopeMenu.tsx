import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { part, plural, T, useGT } from "gt-react";
import {
  CheckIcon,
  CircleSlashIcon,
  FolderIcon,
  FolderPlusIcon,
  ListFilterIcon,
  SettingsIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useReducer,
  useRef,
  useState,
} from "react";

import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { shortcutLabelForCommand } from "~/keybindings";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { textDirection } from "~/textDirection";
import { useDockyardContext } from "../cloud/DockyardOrgSwitcher";
import type { WorkstreamSummary } from "../cloud/multiplayer/multiplayerApi";
import {
  isClosedWorkstreamStatus,
  isNoWorkstreamScopeId,
  NO_WORKSTREAM_SCOPE_ID,
} from "@t3tools/client-runtime/workstreams";
import { useWorkstreams } from "../cloud/multiplayer/multiplayerLiveStore";
import { WorkstreamAvatar } from "../cloud/multiplayer/WorkstreamAvatar";
import { SidebarEnvironmentFilter } from "./SidebarEnvironmentFilter";
import { ProjectRowActions } from "../ProjectComboboxRow";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { ADD_PROJECT_SCOPE_ITEM_VALUE, reduceSidebarProjectScopeMenuState } from "../Sidebar.logic";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxListHeading,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const ALL_PROJECTS_SCOPE_VALUE = "all";
const NO_WORKSTREAM_SCOPE_ITEM_VALUE = "no-workstream";
const WORKSTREAM_SCOPE_ITEM_PREFIX = "workstream:";

const EMPTY_PROJECT_GROUP_MAP: ReadonlyMap<string, SidebarProjectSnapshot> = new Map();
const EMPTY_WORKSTREAM_MAP: ReadonlyMap<string, WorkstreamSummary> = new Map();
const EMPTY_WORKSTREAMS: readonly WorkstreamSummary[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function identityKey(value: string) {
  return value;
}

function workstreamScopeItemKey(workstreamId: string) {
  return `${WORKSTREAM_SCOPE_ITEM_PREFIX}${workstreamId}`;
}

function isWorkstreamScopeItemKey(key: string) {
  return key.startsWith(WORKSTREAM_SCOPE_ITEM_PREFIX);
}

function isWorkstreamSectionItemKey(key: string) {
  return key === NO_WORKSTREAM_SCOPE_ITEM_VALUE || isWorkstreamScopeItemKey(key);
}

function ProjectScopeRowIcon(props: {
  readonly isSelected: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

interface ProjectPickerProps {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
}

export interface SidebarProjectScopeMenuProps extends ProjectPickerProps, ProjectScopeActions {
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly environments: readonly { environmentId: EnvironmentId; label: string }[];
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly onChangeEnvironmentFilter: (next: ReadonlySet<EnvironmentId>) => void;
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly activeWorkstreamScope: WorkstreamSummary | null;
  readonly isNoWorkstreamScope: boolean;
  readonly onSetWorkstreamScopeId: (workstreamId: string | null) => void;
}

interface WorkstreamScopeOptions {
  readonly workstreams: readonly WorkstreamSummary[];
  readonly activeWorkstreamScopeId: string | null;
  readonly onSetWorkstreamScopeId: (workstreamId: string | null) => void;
}

interface ProjectScopeActions {
  readonly projectScopeKeys: readonly string[];
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly onSetProjectScopeKeys: (keys: readonly string[]) => void;
  readonly onToggleProjectScopeKey: (key: string) => void;
  readonly onOpenProjectSettings: (projectGroup: SidebarProjectSnapshot) => void;
  readonly onOpenAddProject: () => void;
}

/**
 * Isolated sidebar project scope dropdown. Keeps transient open/search state and virtualized
 * list work out of `Sidebar` so opening or filtering never re-renders thread rows.
 */
export function SidebarProjectScopeMenu({
  triggerRef,
  environments,
  excludedEnvironmentIds,
  onChangeEnvironmentFilter,
  scopeGroups,
  scopedProjectGroups,
  activeWorkstreamScope,
  isNoWorkstreamScope,
  onSetWorkstreamScopeId,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  ...scope
}: SidebarProjectScopeMenuProps) {
  const gt = useGT();
  const dockyardContext = useDockyardContext();
  const allWorkstreams = useWorkstreams();
  const visibleWorkstreams =
    dockyardContext === null
      ? EMPTY_WORKSTREAMS
      : allWorkstreams.filter((item) => !isClosedWorkstreamStatus(item.status));
  const filterWorkstreams =
    activeWorkstreamScope !== null &&
    !visibleWorkstreams.some((item) => item.id === activeWorkstreamScope.id)
      ? [activeWorkstreamScope, ...visibleWorkstreams]
      : visibleWorkstreams;
  const hasWorkstreams =
    filterWorkstreams.length > 0 ||
    (dockyardContext !== null && allWorkstreams.length > 0) ||
    isNoWorkstreamScope;
  const selected = environments.filter(
    (environment) => !excludedEnvironmentIds.has(environment.environmentId),
  );
  const filtered = selected.length < environments.length;
  const showEnvironmentFilter = environments.length > 1 || filtered;
  const environmentLabel = !filtered
    ? gt`All environments`
    : selected.length === 0
      ? gt`No environments`
      : selected.length === 1
        ? selected[0]!.label
        : gt`${plural(
            { count: selected.length },
            {
              one: part`${{ count: selected.length }} environments`,
              other: part`${{ count: selected.length }} environments`,
            },
          )}`;

  const scopeLabel = isNoWorkstreamScope
    ? gt`No workstream`
    : activeWorkstreamScope !== null
      ? gt`Workstream: ${{ title: activeWorkstreamScope.title }}`
      : scopedProjectGroups.length > 0
        ? gt`Projects: ${{ projects: scopedProjectGroups.map((project) => project.displayName).join(", ") }}`
        : hasWorkstreams
          ? gt`Workstreams & projects`
          : gt`Projects`;
  return (
    <ProjectPicker
      scopeGroups={scopeGroups}
      primaryEnvironmentId={primaryEnvironmentId}
      environmentMachineById={environmentMachineById}
      showProjectEnvironments={showProjectEnvironments}
      scope={scope}
      workstreamScope={
        hasWorkstreams
          ? {
              workstreams: filterWorkstreams,
              activeWorkstreamScopeId: isNoWorkstreamScope
                ? NO_WORKSTREAM_SCOPE_ID
                : (activeWorkstreamScope?.id ?? null),
              onSetWorkstreamScopeId,
            }
          : undefined
      }
      footer={
        showEnvironmentFilter ? (
          <SidebarEnvironmentFilter
            label={environmentLabel}
            selectedCount={selected.length}
            environments={environments}
            excludedEnvironmentIds={excludedEnvironmentIds}
            machineByEnvironmentId={environmentMachineById}
            primaryEnvironmentId={primaryEnvironmentId}
            onChange={onChangeEnvironmentFilter}
          />
        ) : null
      }
    >
      <ComboboxTrigger
        ref={triggerRef}
        render={
          <SidebarHeaderIconButton
            label={
              filtered
                ? gt`${{ projects: scopeLabel }} · ${{ environments: environmentLabel }}`
                : scopeLabel
            }
          />
        }
      >
        {isNoWorkstreamScope ? (
          <CircleSlashIcon className="size-4" />
        ) : activeWorkstreamScope !== null ? (
          <span className="flex shrink-0">
            <WorkstreamAvatar workstream={activeWorkstreamScope} size={16} className="size-4" />
          </span>
        ) : scopedProjectGroups.length > 1 ? (
          <span className="flex shrink-0">
            {scopedProjectGroups.slice(0, 2).map((project, index) => (
              <span
                key={project.projectKey}
                className={
                  index === 0 ? "flex" : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                }
              >
                <ProjectFavicon
                  project={project}
                  fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                  className="size-3.5"
                />
              </span>
            ))}
          </span>
        ) : scopedProjectGroups[0] ? (
          <span className="flex shrink-0">
            <ProjectFavicon
              project={scopedProjectGroups[0]}
              fallbackProjects={groupIconFallbacks(
                scopedProjectGroups[0].memberProjects,
                scopedProjectGroups[0],
              )}
              className="size-4"
            />
          </span>
        ) : (
          <ListFilterIcon className="size-4" />
        )}
        {filtered ? (
          <span
            aria-hidden
            className="absolute top-1 right-1 size-1.5 rounded-full bg-warning ring-2 ring-sidebar"
          />
        ) : null}
      </ComboboxTrigger>
    </ProjectPicker>
  );
}

type ProjectPickerSelection =
  | { readonly scope: ProjectScopeActions; readonly onPick?: never }
  | { readonly scope?: never; readonly onPick: (project: SidebarProjectSnapshot) => void };

export function ProjectPicker({
  children,
  footer,
  scopeGroups,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  scope,
  workstreamScope,
  onPick,
}: ProjectPickerProps &
  ProjectPickerSelection & {
    readonly children: ReactNode;
    readonly footer?: ReactNode;
    readonly workstreamScope?: WorkstreamScopeOptions | undefined;
  }) {
  const gt = useGT();
  const projectScopeKeys = scope?.projectScopeKeys ?? [];
  const workstreams = workstreamScope?.workstreams ?? EMPTY_WORKSTREAMS;
  const activeWorkstreamScopeId = workstreamScope?.activeWorkstreamScopeId ?? null;
  const hasWorkstreams = workstreamScope !== undefined;
  const [menuState, dispatchMenu] = useReducer(reduceSidebarProjectScopeMenuState, {
    open: false,
    query: "",
  });
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = menuState.open || popupMounted;
  const baseFilter = ComboboxPrimitive.useFilter();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const combobox = useVirtualizedCombobox();
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);

  // Keeping string keys available while closed lets Base UI track selectedIndex before open
  // without allocating row maps or search sets.
  const baseKeys: readonly string[] = [
    ...(hasWorkstreams ? [NO_WORKSTREAM_SCOPE_ITEM_VALUE] : []),
    ...workstreams.map((workstream) => workstreamScopeItemKey(workstream.id)),
    ...(scope ? [ADD_PROJECT_SCOPE_ITEM_VALUE, ALL_PROJECTS_SCOPE_VALUE] : []),
    ...scopeGroups.map((project) => project.projectKey),
  ];
  const projectGroupByScopeKey: ReadonlyMap<string, SidebarProjectSnapshot> = hasPopupContent
    ? new Map(scopeGroups.map((project) => [project.projectKey, project] as const))
    : EMPTY_PROJECT_GROUP_MAP;
  const workstreamByScopeKey: ReadonlyMap<string, WorkstreamSummary> = hasPopupContent
    ? new Map(
        workstreams.map(
          (workstream) => [workstreamScopeItemKey(workstream.id), workstream] as const,
        ),
      )
    : EMPTY_WORKSTREAM_MAP;

  // Pinning from a row keeps rows in place while the menu is open.
  const orderedKeys = useOrderWhileOpen(baseKeys, identityKey, hasPopupContent);

  const projectScopeKeySet: ReadonlySet<string> = hasPopupContent
    ? new Set(projectScopeKeys)
    : EMPTY_STRING_SET;

  const activeWorkstreamKey =
    activeWorkstreamScopeId === null
      ? null
      : isNoWorkstreamScopeId(activeWorkstreamScopeId)
        ? NO_WORKSTREAM_SCOPE_ITEM_VALUE
        : workstreamScopeItemKey(activeWorkstreamScopeId);
  const selectedKey = !scope
    ? null
    : activeWorkstreamKey !== null
      ? (orderedKeys.find((key) => key === activeWorkstreamKey) ?? null)
      : projectScopeKeys.length > 1
        ? null
        : (orderedKeys.find((key) => key === (projectScopeKeys[0] ?? ALL_PROJECTS_SCOPE_VALUE)) ??
          ALL_PROJECTS_SCOPE_VALUE);

  const initialSelectedIndex = hasPopupContent
    ? activeWorkstreamKey !== null
      ? orderedKeys.indexOf(activeWorkstreamKey)
      : projectScopeKeys.length > 0
        ? orderedKeys.indexOf(projectScopeKeys[0]!)
        : -1
    : -1;

  const normalizedQuery = hasPopupContent ? menuState.query.trim().normalize("NFC") : "";
  const filteredKeys: readonly string[] =
    !hasPopupContent || normalizedQuery.length === 0
      ? orderedKeys
      : orderedKeys.filter((key) => {
          if (key === ALL_PROJECTS_SCOPE_VALUE || key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
            return false;
          }
          if (key === NO_WORKSTREAM_SCOPE_ITEM_VALUE) {
            return baseFilter.contains(gt`No workstream`.normalize("NFC"), normalizedQuery);
          }
          if (isWorkstreamScopeItemKey(key)) {
            const workstream = workstreamByScopeKey.get(key);
            if (workstream === undefined) return false;
            return (
              baseFilter.contains(workstream.title.normalize("NFC"), normalizedQuery) ||
              (workstream.teamSlug != null &&
                baseFilter.contains(`@${workstream.teamSlug}`.normalize("NFC"), normalizedQuery))
            );
          }
          const project = projectGroupByScopeKey.get(key);
          return (
            project !== undefined &&
            baseFilter.contains(project.displayName.normalize("NFC"), normalizedQuery)
          );
        });

  const firstWorkstreamIndex = hasWorkstreams
    ? filteredKeys.findIndex((key) => isWorkstreamSectionItemKey(key))
    : -1;
  const firstProjectIndex = hasWorkstreams
    ? filteredKeys.findIndex((key) => !isWorkstreamSectionItemKey(key))
    : -1;

  const labelForKey = (key: string) => {
    if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) return gt`Add project`;
    if (key === ALL_PROJECTS_SCOPE_VALUE) return gt`All projects`;
    if (key === NO_WORKSTREAM_SCOPE_ITEM_VALUE) return gt`No workstream`;
    if (isWorkstreamScopeItemKey(key)) {
      return workstreamByScopeKey.get(key)?.title ?? key;
    }
    return projectGroupByScopeKey.get(key)?.displayName ?? key;
  };

  const pinShortcutLabel =
    hasPopupContent && scope ? shortcutLabelForCommand(scope.keybindings, "thread.pin") : null;

  const handleProjectSettings = (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    projectGroup: SidebarProjectSnapshot,
  ) => {
    if (!scope) return;
    event.preventDefault();
    event.stopPropagation();
    suppressNextScopeChangeRef.current = true;
    combobox.clearHighlight();
    dispatchMenu({ type: "project-settings-opened" });
    scope.onOpenProjectSettings(projectGroup);
  };

  const commitKeySelection = (key: string) => {
    if (!scope) {
      const project = projectGroupByScopeKey.get(key);
      if (project) onPick(project);
      return;
    }
    if (key === NO_WORKSTREAM_SCOPE_ITEM_VALUE) {
      if (workstreamScope) {
        workstreamScope.onSetWorkstreamScopeId(
          isNoWorkstreamScopeId(activeWorkstreamScopeId) ? null : NO_WORKSTREAM_SCOPE_ID,
        );
      }
      return;
    }
    if (isWorkstreamScopeItemKey(key)) {
      const workstream = workstreamByScopeKey.get(key);
      if (workstream && workstreamScope) {
        workstreamScope.onSetWorkstreamScopeId(
          activeWorkstreamScopeId === workstream.id ? null : workstream.id,
        );
      }
      return;
    }
    if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
      dispatchMenu({ type: "open-changed", open: false });
      scope.onOpenAddProject();
      return;
    }
    if (key === ALL_PROJECTS_SCOPE_VALUE) {
      scope.onSetProjectScopeKeys([]);
    } else {
      scope.onSetProjectScopeKeys([key]);
    }
  };

  const listExtraData = {
    projectScopeKeys,
    activeWorkstreamScopeId,
    workstreams,
    firstWorkstreamIndex,
    firstProjectIndex,
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    scopeGroups,
  };

  const wrapWithSectionHeading = (index: number, key: string, row: ReactNode) => {
    if (index === firstWorkstreamIndex) {
      return (
        <div key={key}>
          <ComboboxListHeading>{gt`Workstreams`}</ComboboxListHeading>
          {row}
        </div>
      );
    }
    if (index === firstProjectIndex) {
      return (
        <div key={key} className={index > 0 ? "mt-1 border-t border-border/60 pt-1" : undefined}>
          <ComboboxListHeading>{gt`Projects`}</ComboboxListHeading>
          {row}
        </div>
      );
    }
    return row;
  };

  return (
    <Combobox
      items={orderedKeys}
      filteredItems={filteredKeys}
      autoHighlight
      virtualized
      itemToStringLabel={labelForKey}
      open={menuState.open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (open) {
          suppressNextScopeChangeRef.current = false;
          setPopupMounted(true);
        }
        if (!open) combobox.clearHighlight();
        dispatchMenu({ type: "open-changed", open });
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setPopupMounted(false);
      }}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(menuState.open, key, eventDetails);
      }}
      value={selectedKey}
      onValueChange={(key, eventDetails) => {
        if (suppressNextScopeChangeRef.current) {
          suppressNextScopeChangeRef.current = false;
          return;
        }
        if (!key) {
          if (
            eventDetails.reason === "item-press" &&
            activeWorkstreamScopeId !== null &&
            workstreamScope
          ) {
            workstreamScope.onSetWorkstreamScopeId(null);
          }
          return;
        }
        if (
          scope &&
          !isWorkstreamSectionItemKey(key) &&
          key !== ADD_PROJECT_SCOPE_ITEM_VALUE &&
          key !== ALL_PROJECTS_SCOPE_VALUE &&
          eventDetails.event instanceof MouseEvent &&
          eventDetails.event.shiftKey
        ) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          scope.onToggleProjectScopeKey(key);
          return;
        }
        commitKeySelection(key);
      }}
    >
      {children}
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <ComboboxPopup
        maxHeight={footer ? "available" : "default"}
        aria-label={hasWorkstreams ? gt`Workstreams & projects` : gt`Projects`}
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(18rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => closeType === "keyboard"}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={hasWorkstreams ? gt`Search workstreams and projects` : gt`Search projects`}
          placeholder={
            hasWorkstreams ? gt`Search workstreams and projects...` : gt`Search projects...`
          }
          value={menuState.query}
          onKeyDown={(event) => {
            if (
              !scope ||
              event.defaultPrevented ||
              event.nativeEvent.isComposing ||
              event.keyCode === 229
            ) {
              return;
            }
            const scopeKey = combobox.getHighlightedKey();
            const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
            // The thread pin shortcut pins the highlighted project here.
            if (
              project &&
              canPinProjectGroup(project) &&
              isProjectPinShortcut(event, scope.keybindings)
            ) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectGroupPin(project);
              return;
            }
            if (event.ctrlKey || event.altKey || event.metaKey) return;
            if (event.shiftKey && event.key === "Enter") {
              if (!project) return;
              event.preventDefault();
              scope.onToggleProjectScopeKey(project.projectKey);
              return;
            }
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
              return;
            }
            if (project) handleProjectSettings(event, project);
          }}
          onChange={(event) => {
            dispatchMenu({
              type: "query-changed",
              query: event.target.value,
            });
          }}
        />
        <ComboboxEmpty>
          {hasWorkstreams ? (
            <T>No matching workstreams or projects.</T>
          ) : (
            <T>No matching projects.</T>
          )}
        </ComboboxEmpty>
        <VirtualizedComboboxList
          items={filteredKeys}
          controller={combobox}
          extraData={listExtraData}
          initialSelectedIndex={initialSelectedIndex}
          searchQuery={menuState.query}
          getItemType={
            hasWorkstreams
              ? (_item, index) =>
                  index === firstWorkstreamIndex
                    ? "workstreams-heading-row"
                    : index === firstProjectIndex
                      ? index > 0
                        ? "projects-divided-heading-row"
                        : "projects-heading-row"
                      : "row"
              : undefined
          }
          aria-multiselectable={!!scope}
          aria-label={hasWorkstreams ? gt`Workstreams & projects` : gt`Projects`}
          renderItem={(key, index) => {
            const label = labelForKey(key);
            if (key === NO_WORKSTREAM_SCOPE_ITEM_VALUE) {
              const isSelected = isNoWorkstreamScopeId(activeWorkstreamScopeId);
              return wrapWithSectionHeading(
                index,
                key,
                <ComboboxItem
                  key={key}
                  index={index}
                  aria-posinset={index + 1}
                  aria-setsize={filteredKeys.length}
                  hideIndicator
                  value={key}
                  aria-selected={isSelected}
                  data-selected={undefined}
                >
                  <ProjectScopeRowIcon isSelected={isSelected}>
                    <CircleSlashIcon className="size-4 shrink-0 text-muted-foreground" />
                  </ProjectScopeRowIcon>
                  <span className="min-w-0 flex-1 truncate text-sm">{label}</span>
                  {/* Keeps row as tall as the project rows. */}
                  <span className="h-7 w-0 shrink-0 sm:h-6" />
                </ComboboxItem>,
              );
            }
            if (isWorkstreamScopeItemKey(key)) {
              const workstream = workstreamByScopeKey.get(key) ?? null;
              const isSelected = workstream !== null && activeWorkstreamScopeId === workstream.id;
              return wrapWithSectionHeading(
                index,
                key,
                <ComboboxItem
                  key={key}
                  index={index}
                  aria-posinset={index + 1}
                  aria-setsize={filteredKeys.length}
                  hideIndicator
                  value={key}
                  aria-selected={isSelected}
                  data-selected={undefined}
                >
                  <ProjectScopeRowIcon isSelected={isSelected}>
                    {workstream ? (
                      <WorkstreamAvatar workstream={workstream} size={16} className="size-4" />
                    ) : null}
                  </ProjectScopeRowIcon>
                  <span className="min-w-0 flex-1 truncate text-sm" dir={textDirection(label)}>
                    {label}
                  </span>
                  {workstream?.teamSlug ? (
                    <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                      @{workstream.teamSlug}
                    </span>
                  ) : null}
                  {/* Keeps workstream rows as tall as the project rows. */}
                  <span className="h-7 w-0 shrink-0 sm:h-6" />
                </ComboboxItem>,
              );
            }
            if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
              return wrapWithSectionHeading(
                index,
                key,
                <ComboboxItem
                  key={key}
                  index={index}
                  aria-posinset={index + 1}
                  aria-setsize={filteredKeys.length}
                  hideIndicator
                  value={key}
                >
                  <FolderPlusIcon className="size-4 shrink-0" />
                  <span dir="auto" className="min-w-0 truncate text-sm">
                    {label}
                  </span>
                  {/* Keeps "Add project" as tall as the project rows. */}
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                </ComboboxItem>,
              );
            }
            const project = projectGroupByScopeKey.get(key) ?? null;
            const isSelected = project
              ? projectScopeKeySet.has(key)
              : activeWorkstreamScopeId === null && projectScopeKeys.length === 0;
            return wrapWithSectionHeading(
              index,
              key,
              <ComboboxItem
                key={key}
                index={index}
                aria-posinset={index + 1}
                aria-setsize={filteredKeys.length}
                hideIndicator
                value={key}
                aria-selected={isSelected}
                // The icon badge marks selection; Base UI's single value would shade one row.
                data-selected={undefined}
                data-touch-menu={project ? "" : undefined}
                onContextMenu={(event) => {
                  if (project) handleProjectSettings(event, project);
                }}
              >
                <ProjectScopeRowIcon isSelected={isSelected}>
                  {project ? (
                    <ProjectFavicon
                      project={project}
                      fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                      className="size-4 shrink-0"
                      defer
                    />
                  ) : (
                    <FolderIcon className="size-4 shrink-0" />
                  )}
                </ProjectScopeRowIcon>
                <span
                  className="min-w-0 truncate text-sm"
                  dir={project ? textDirection(label) : undefined}
                >
                  {label}
                </span>
                {project && showProjectEnvironments ? (
                  <ProjectEnvironmentBadge
                    group={project}
                    primaryEnvironmentId={primaryEnvironmentId}
                    machineByEnvironmentId={environmentMachineById}
                  />
                ) : null}
                {project && scope ? (
                  <ProjectRowActions
                    pin={
                      canPinProjectGroup(project) ? (
                        <ProjectPinButton
                          name={project.displayName}
                          pinned={project.pinned}
                          shortcutLabel={pinShortcutLabel}
                          onToggle={() => toggleProjectGroupPin(project)}
                        />
                      ) : null
                    }
                    settings={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        tabIndex={-1}
                        aria-hidden="true"
                        title={gt`Project settings for ${{ project: project.displayName }}`}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          handleProjectSettings(event, project);
                        }}
                      >
                        <SettingsIcon className="size-3.5" />
                      </Button>
                    }
                  />
                ) : (
                  // Keeps "All projects" as tall as the project rows.
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                )}
              </ComboboxItem>,
            );
          }}
        />
        {footer}
      </ComboboxPopup>
    </Combobox>
  );
}
