import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import * as commandPalette from "../commandPaletteBus";
import * as newThread from "../hooks/useHandleNewThread";
import * as settings from "../hooks/useSettings";
import * as storage from "../hooks/useLocalStorage";
import * as threadActions from "../lib/chatThreadActions";
import * as entities from "../state/entities";
import * as projectsState from "../state/projects";
import { useUiStateStore } from "../uiStateStore";
import * as Atom from "effect/reactivity/Atom";
import type { Project } from "../types";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { installChatRouteCommands } from "./chatRouteCommands";
import * as dispatcher from "./dispatcher";

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("new thread commands", () => {
  it.each([
    { mode: "normal", count: 2, command: "chat.new" },
    { mode: "boring", count: 1, command: "chat.new" },
    { mode: "boring", count: 2, command: "chat.newLocal" },
  ] as const)("$mode sidebar, $count projects, $command: starts a draft directly", (scenario) => {
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([project("active"), project("idle")].slice(0, scenario.count));
    using _ready = vi
      .spyOn(projectsState, "defaultProjectFallbackReadyAtom")
      .mockReturnValue(Atom.make(true));
    using storedProject = vi.spyOn(storage, "getLocalStorageItem").mockReturnValue("local:active");
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    using startLocal = vi.spyOn(threadActions, "startNewThreadFromContext").mockResolvedValue(true);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const commands = register.mock.calls[0]![0];
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;

    storedProject.mockReturnValue("local:idle");
    commands[scenario.command]!(event);

    expect(openPicker).not.toHaveBeenCalled();
    expect(startLocal).toHaveBeenCalledOnce();
    expect(startLocal.mock.calls[0]![0].defaultProjectRef).toEqual({
      environmentId: "local",
      projectId: scenario.count === 1 ? "active" : "idle",
    });
  });

  it("starts in the project the sidebar is filtered to without opening the picker", () => {
    using _settings = vi
      .spyOn(settings, "getClientSettings")
      .mockReturnValue(DEFAULT_CLIENT_SETTINGS);
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([project("active"), project("idle")]);
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const handleNewThread = vi.fn(async () => {});
    using _handler = vi
      .spyOn(newThread, "createNewThreadHandler")
      .mockReturnValue(handleNewThread as never);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const idleKey = buildSidebarProjectSnapshots({
      projects: [project("idle")],
      groupScratchProjects: true,
      settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
      primaryEnvironmentId: null,
      resolveEnvironmentLabel: () => null,
    })[0]!.projectKey;
    const previous = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(previous, true));
    useUiStateStore.setState({ sidebarProjectScopeKeys: [idleKey] });

    const start = () =>
      register.mock.calls[0]![0]["chat.new"]!({
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent);

    start();
    expect(openPicker).not.toHaveBeenCalled();
    expect(handleNewThread).toHaveBeenCalledWith({ environmentId: "local", projectId: "idle" });

    const remote = { ...project("remote"), environmentId: EnvironmentId.make("studio") };
    _projects.mockReturnValue([project("idle"), remote]);
    useUiStateStore.setState({
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: [EnvironmentId.make("local")],
    });
    start();
    expect(handleNewThread).toHaveBeenLastCalledWith({
      environmentId: "studio",
      projectId: "remote",
    });
  });

  it.each([
    { mode: "normal", activeExcluded: true },
    { mode: "normal", activeExcluded: false },
    { mode: "boring", activeExcluded: false },
  ] as const)(
    "$mode sidebar with excluded environment (activeExcluded=$activeExcluded) targets a visible environment",
    ({ mode, activeExcluded }) => {
      using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
        ...DEFAULT_CLIENT_SETTINGS,
        boringSidebarEnabled: mode === "boring",
      });
      const localProject = project("local-app");
      const studioA = { ...project("studio-a"), environmentId: EnvironmentId.make("studio") };
      const studioB = { ...project("studio-b"), environmentId: EnvironmentId.make("studio") };
      using _projects = vi
        .spyOn(entities, "readProjects")
        .mockReturnValue([localProject, studioA, studioB]);
      using _thread = vi.spyOn(entities, "readThreadShell").mockReturnValue(
        activeExcluded
          ? ({
              environmentId: localProject.environmentId,
              id: ThreadId.make("local-thread"),
              projectId: localProject.id,
            } as never)
          : null,
      );
      using _ready = vi
        .spyOn(projectsState, "defaultProjectFallbackReadyAtom")
        .mockReturnValue(Atom.make(false));
      using _storedProject = vi
        .spyOn(storage, "getLocalStorageItem")
        .mockReturnValue("local:local-app");
      using openPicker = vi
        .spyOn(commandPalette, "openCommandPalette")
        .mockImplementation(() => {});
      using startLocal = vi
        .spyOn(threadActions, "startNewThreadFromContext")
        .mockResolvedValue(true);
      using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
      const router = {
        state: {
          matches: activeExcluded
            ? [{ params: { environmentId: "local", threadId: "local-thread" } }]
            : [],
        },
      } as unknown as AnyRouter;
      using stack = new DisposableStack();
      const previous = useUiStateStore.getState();
      stack.defer(() => useUiStateStore.setState(previous, true));
      useUiStateStore.setState({
        sidebarProjectScopeKeys: [],
        sidebarExcludedEnvironmentIds: [EnvironmentId.make("local")],
      });
      stack.defer(installChatRouteCommands(router));

      register.mock.calls[0]![0]["chat.new"]!({
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent);

      expect(openPicker).not.toHaveBeenCalled();
      expect(startLocal).toHaveBeenCalledOnce();
      expect(startLocal.mock.calls[0]![0]).toMatchObject({
        activeThread: undefined,
        activeDraftThread: null,
        defaultProjectRef: { environmentId: "studio", projectId: "studio-a" },
      });
    },
  );
});
