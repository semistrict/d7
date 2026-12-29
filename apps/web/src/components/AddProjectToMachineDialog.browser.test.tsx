import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";

const clone = vi.hoisted(() => vi.fn());
const snapshots = vi.hoisted(() => vi.fn<() => ReadonlyArray<ProjectCloneSnapshot>>());

vi.mock(import("../lib/addProjectToMachine"), async (original) => ({
  ...(await original()),
  addProjectToMachine: clone,
}));
vi.mock(import("../state/projectClones"), async (original) => ({
  ...(await original()),
  // Clones land on the target machine only.
  useEnvironmentProjectClones: (environmentId) =>
    environmentId === "environment-2" ? snapshots() : [],
}));

const project = vi.hoisted(() => {
  let value: unknown = null;
  const listeners = new Set<() => void>();
  return {
    // Each test starts from no project and no listeners left by an earlier test.
    setup: (initial: unknown) => {
      value = initial;
      listeners.clear();
    },
    get: () => value,
    set: (next: unknown) => {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock(import("../state/entities"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await original()),
    readProject: (() => project.get()) as never,
    subscribeProject: ((_ref: unknown, listener: (value: unknown) => void) =>
      project.subscribe(() => listener(project.get()))) as never,
    useProject: (() => useSyncExternalStore(project.subscribe, project.get)) as never,
  };
});
const environmentTargets = vi.hoisted(() => ({
  current: [
    {
      environmentId: "environment-2" as EnvironmentId,
      label: "Remote machine",
      machine: "linux" as const,
    },
  ] as ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly machine: "linux" | "cloud";
  }>,
}));

vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      { environmentId: EnvironmentId.make("environment-2") },
      {
        environmentId: EnvironmentId.make("environment-cloud"),
        label: "Dockyard Cloud",
        serverConfig: {
          environment: {
            platform: { os: "linux", machine: "cloud" },
            capabilities: { repositoryIdentity: true, projectCloneTracking: true },
          },
          settings: { addProjectBaseDirectory: "/home/agent/workspace" },
        },
      },
      {
        environmentId: EnvironmentId.make("environment-1"),
        label: "Ramon's MacBook Pro",
        serverConfig: {
          environment: {
            platform: { os: "darwin", machine: "laptop" },
            capabilities: { ignoredFileListing: true, ignoredFileSearch: true },
          },
        },
      },
      {
        environmentId: EnvironmentId.make("environment-3"),
        serverConfig: {
          environment: {
            platform: { machine: "linux" },
            capabilities: { ignoredFileListing: true, ignoredFileSearch: true },
          },
        },
      },
    ],
  })) as never,
}));
vi.mock(import("../state/projects"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const actual = await original();
  const listing = Atom.make(
    AsyncResult.success({ files: [{ path: ".env", byteLength: 12 }], truncated: true }),
  );
  return {
    ...actual,
    projectEnvironment: { ...actual.projectEnvironment, listIgnoredFiles: () => listing },
  };
});
vi.mock(import("../hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() => () => undefined) as never,
}));
vi.mock(import("../hooks/useAddProjectTargets"), async (original) => ({
  ...(await original()),
  useAddProjectTargets: () => environmentTargets.current,
}));
vi.mock(import("../hooks/useLogicalProjectEnvironments"), async (original) => ({
  ...(await original()),
  useLogicalProjectEnvironments: (() => []) as never,
}));
vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => ({ _tag: "Success" })) as never,
}));
import {
  AddProjectToMachineDialogHost,
  openAddProjectToMachine,
} from "./AddProjectToMachineDialog";

const environmentId = EnvironmentId.make("environment-1");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
const PROJECT = {
  environmentId,
  id: projectRef.projectId,
  title: "Repo",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
};

describe("AddProjectToMachineDialog", () => {
  it("keeps the move waiting in the clone dialog until project setup finishes", async () => {
    environmentTargets.current = [
      {
        environmentId: EnvironmentId.make("environment-2"),
        label: "Remote machine",
        machine: "linux",
      },
    ];
    project.setup(PROJECT);
    const ready = Promise.withResolvers<ProjectId>();
    clone.mockImplementationOnce(() => ready.promise);
    const onReady = vi.fn();
    const targetEnvironmentId = EnvironmentId.make("environment-2");
    await using screen = await render(<AddProjectToMachineDialogHost />);

    await act(() => openAddProjectToMachine({ projectRef, targetEnvironmentId, onReady }));
    await screen.getByRole("textbox", { name: /^Folder on/ }).fill("/checkout");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByRole("button", { name: "Starting…" })).toBeDisabled();
    expect(onReady).not.toHaveBeenCalled();
    const projectId = ProjectId.make("cloned-project");
    await act(() => ready.resolve(projectId));
    await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
    expect(onReady).toHaveBeenCalledWith(scopeProjectRef(targetEnvironmentId, projectId));
  });

  it("shows direct GitHub HTTPS clone without SSH toggle or Mac ignored files for cloud targets", async () => {
    const cloudEnvironmentId = EnvironmentId.make("environment-cloud");
    environmentTargets.current = [
      {
        environmentId: cloudEnvironmentId,
        label: "Dockyard Cloud",
        machine: "cloud",
      },
    ];
    project.setup({
      ...PROJECT,
      title: "d7",
      workspaceRoot: "/Users/ramon/src/d7",
      repositoryIdentity: {
        canonicalKey: "github.com/semistrict/d7",
        displayName: "semistrict/d7",
        provider: "github",
        rootPath: "/Users/ramon/src/d7",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "git@github.com:semistrict/d7.git",
        },
      },
    });
    clone.mockReset();
    clone.mockResolvedValueOnce(ProjectId.make("proj-cloud-d7"));

    await using screen = await render(<AddProjectToMachineDialogHost />);
    await act(() =>
      openAddProjectToMachine({ projectRef, targetEnvironmentId: cloudEnvironmentId }),
    );

    await expect
      .element(screen.getByRole("heading", { name: "Clone to Dockyard Cloud" }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByText("https://github.com/semistrict/d7.git"))
      .toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "SSH" })).not.toBeInTheDocument();
    await expect.element(screen.getByText("Copy ignored files")).not.toBeInTheDocument();
    await expect.element(screen.getByText("Ramon's MacBook Pro")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("textbox", { name: "Folder on Dockyard Cloud" }))
      .toHaveValue("/home/agent/workspace/d7");

    await screen.getByRole("button", { name: "Clone to Dockyard Cloud" }).click();
    expect(clone).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { environmentId: cloudEnvironmentId, label: "Dockyard Cloud" },
        remoteUrl: "https://github.com/semistrict/d7.git",
        destinationPath: "/home/agent/workspace/d7",
        files: [],
      }),
      undefined,
    );
  });
});
