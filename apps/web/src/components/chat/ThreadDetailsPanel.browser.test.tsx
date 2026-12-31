import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthSourceControlWriteScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsRef } from "@t3tools/contracts/git";
import type { HotbedThreadCommandsResult } from "@t3tools/contracts/hotbed";
import { ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const decodeIssueLink = Schema.decodeUnknownSync(ThreadIssueLink);
const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  configAtom: null as unknown,
  hotbedEnabled: false,
  hotbedCommandsAtom: null as unknown,
  presentationAtom: null as unknown,
  hasServerThread: true,
  trackedFolders: [] as string[],
  statusAtom: null as unknown,
  refsAtom: null as unknown,
  dockyardSignedIn: false,
  claimedTasks: [] as unknown[],
  commitHook: Promise.withResolvers<{ createdBranch?: string }>(),
}));

// The read of t3.json is a cache: a re-read is the only way to see what is on disk now.
const t3File = vi.hoisted(() => ({
  disk: "",
  cached: "",
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((_environmentId: unknown, _cwd: string, relativePath: string | null) => {
      const contents = useSyncExternalStore(
        (listener) => {
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => t3File.cached,
      );
      const refresh = () => {
        t3File.cached = t3File.disk;
        for (const listener of t3File.listeners) listener();
      };
      const data =
        relativePath === "t3.json" && contents !== ""
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const threadShell = (ref: unknown) =>
    ref === null || !state.hasServerThread
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          runtime: null,
          pullRequests: state.pullRequests,
          issues: state.issues,
        };
  return {
    ...(await importOriginal()),
    useProject: ((ref: unknown) =>
      ref === null
        ? null
        : {
            id: "project",
            environmentId: "environment",
            title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
            workspaceRoot: state.workspaceRoot,
            scripts: [],
            trackedFolders: state.trackedFolders,
          }) as never,
    useProjects: (() => []) as never,
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
    useThreadIssueLinks: (() => state.issues) as never,
    useServerConfigs: (() =>
      new Map(
        state.configLoaded
          ? [
              [
                EnvironmentId.make("environment"),
                {
                  scratchWorkspaceRoot: SCRATCH_ROOT,
                  environment: {
                    capabilities: { pullRequests: true },
                    platform: { os: "darwin" },
                  },
                },
              ],
            ]
          : [],
      )) as never,
    useServerConfigEnvironmentIds: () =>
      new Set(state.configLoaded ? [EnvironmentId.make("environment")] : []),
  };
});
vi.mock(import("~/state/presentation"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: (() =>
        state.presentationAtom ?? Atom.make({ connection: { phase: "connected" } })) as never,
    },
  };
});
vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
      hotbedThreadCommands: (() =>
        state.hotbedCommandsAtom ??
        Atom.make(AsyncResult.initial<HotbedThreadCommandsResult, never>())) as never,
      stopHotbedCommand: {
        ...actual.serverEnvironment.stopHotbedCommand,
        permissionAtom: (() => Atom.make(true)) as never,
      },
    },
  };
});
vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
    useEnvironmentScope: (_environmentId, scope) => scope === AuthSourceControlWriteScope,
    readEnvironmentScope: (_environmentId, scope) => scope === AuthSourceControlWriteScope,
  };
});
// Neither folder is a repository by default, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: vi.fn(() => state.statusAtom ?? notARepo) as never,
      listRefs: (() => state.refsAtom) as never,
      refreshLocalStatusForPicker: {
        ...actual.vcsEnvironment.refreshLocalStatusForPicker,
        run: () => Effect.void,
      } as never,
      switchRef: {
        ...actual.vcsEnvironment.switchRef,
        run: (_registry: unknown, target: { input: { refName: string } }) =>
          Effect.succeed({ refName: target.input.refName }),
      } as never,
    },
    // Every commit waits for the hook, which rejects it.
    vcsActionManager: {
      ...actual.vcsActionManager,
      runStackedAction: () => ({
        label: "commit",
        run: (_registry, input) =>
          Effect.promise(() => state.commitHook.promise).pipe(
            Effect.tap((created) =>
              Effect.sync(() =>
                input.onProgress?.({
                  actionId: input.actionId,
                  cwd: state.folder,
                  action: input.action,
                  kind: "action_failed",
                  phase: "commit",
                  message: "Rejected by hook",
                  ...created,
                }),
              ),
            ),
            Effect.andThen(Effect.fail("Rejected by hook")),
          ),
      }),
    },
  };
});

vi.mock(import("~/components/cloud/DockyardOrgSwitcher"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useDockyardContext: (() =>
      state.dockyardSignedIn
        ? {
            org: { id: "org_1", slug: "semistrict", name: "Semistrict" },
            user: { userId: "usr_1", displayName: "Ramon", avatarUrl: null },
          }
        : null) as never,
  };
});

vi.mock(import("~/components/cloud/multiplayer/multiplayerLiveStore"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useActiveClaimedTasksForThread: (() => state.claimedTasks) as never,
  };
});

vi.mock(import("@tanstack/react-router"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    Link: (({
      to,
      params,
      search,
      children,
      ...rest
    }: {
      to?: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      children?: unknown;
      [key: string]: unknown;
    }) => {
      let href = typeof to === "string" ? to : "#";
      if (params) {
        for (const [key, value] of Object.entries(params)) {
          href = href.replace(`$${key}`, encodeURIComponent(value));
        }
      }
      if (search && Object.keys(search).length > 0) {
        href += `?${new URLSearchParams(search).toString()}`;
      }
      return (
        <a href={href} {...rest}>
          {children as never}
        </a>
      );
    }) as never,
  };
});

import { fakeTimers, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { vcsEnvironment } from "../../state/vcs";
import { useThreadRepositoryPinsStore } from "../../threadRepositoryPinsStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { GitActionsControl } from "../GitActionsControl";
import { PopoverCreateHandle } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";
import { ThreadDetailsContext } from "./ThreadDetailsUsage";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  issues?: ThreadIssueLink[];
  configLoaded?: boolean;
  hasServerThread?: boolean;
  repo?: { currentBranch: string; refs: readonly VcsRef[] };
  workingTree?: { insertions: number; deletions: number; files?: readonly string[] };
  draftId?: DraftId;
  hotbedCommands?: HotbedThreadCommandsResult;
}) {
  state.configLoaded = input.configLoaded ?? true;
  state.hotbedEnabled = input.hotbedCommands !== undefined;
  state.hotbedCommandsAtom =
    input.hotbedCommands !== undefined
      ? Atom.make(AsyncResult.success(input.hotbedCommands))
      : null;
  if (state.configAtom === null) {
    state.configAtom = Atom.make<unknown>(undefined);
  }
  appAtomRegistry.set(
    state.configAtom as Atom.Writable<unknown>,
    state.configLoaded
      ? {
          scratchWorkspaceRoot: SCRATCH_ROOT,
          environment: {
            capabilities: {
              pullRequests: true,
              ...(state.hotbedEnabled ? { hotbedCommands: true } : {}),
            },
            platform: { os: "darwin" },
          },
          settings: {},
        }
      : undefined,
  );
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.trackedFolders = [];
  state.pullRequests = input.pullRequests ?? [];
  state.issues = input.issues ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.dockyardSignedIn = false;
  state.claimedTasks = [];
  state.statusAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: input.repo.currentBranch,
          hasWorkingTreeChanges: input.workingTree !== undefined,
          workingTree: {
            rootPath: input.workspaceRoot,
            files: (input.workingTree?.files ?? []).map((path) => ({
              path,
              insertions: 1,
              deletions: 0,
            })),
            insertions: input.workingTree?.insertions ?? 0,
            deletions: input.workingTree?.deletions ?? 0,
          },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          aheadOfDefaultCount: 0,
          pr: null,
        }),
      )
    : null;
  state.refsAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          refs: input.repo.refs,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: input.repo.refs.length,
        }),
      )
    : null;
  state.commitHook = Promise.withResolvers();
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    openChanges: vi.fn(),
    [Symbol.dispose]: () => {
      if (input.draftId) useComposerDraftStore.getState().clearDraftThread(input.draftId);
      anchor.remove();
    },
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
}));

function Panel({
  fixture,
  draftId,
  draftEnvMode,
  worktreePath,
  isGitRepo = false,
  offersWorkspaceModes = false,
  forceNewWorktree = false,
  onMachines = false,
  withScripts = false,
}: {
  fixture: ReturnType<typeof setup>;
  draftId?: DraftId;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  worktreePath?: string | null;
  isGitRepo?: boolean;
  offersWorkspaceModes?: boolean;
  forceNewWorktree?: boolean;
  onMachines?: boolean;
  withScripts?: boolean;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: noop,
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: placement,
        }}
      >
        <ThreadDetailsPanel
          anchor={fixture.anchor}
          handle={fixture.handle}
          environmentId={threadRef.environmentId}
          threadId={threadRef.threadId}
          projectId={ProjectId.make("project")}
          {...(draftId ? { draftId } : {})}
          composerDraftTarget={draftId ?? threadRef}
          worktreePath={
            worktreePath !== undefined
              ? worktreePath
              : draftEnvMode === undefined
                ? state.folder
                : null
          }
          isServerThread={draftEnvMode === undefined}
          activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
          activeProjectScripts={withScripts ? [] : undefined}
          preferredScriptId={null}
          keybindings={[]}
          availableEditors={[]}
          showOpenInPicker={false}
          openInShortcutEnabled={false}
          gitCwd={state.folder}
          workspaceMutationId={null}
          isGitRepo={isGitRepo}
          offersWorkspaceModes={offersWorkspaceModes}
          forceNewWorktree={forceNewWorktree}
          envLocked={draftEnvMode === undefined}
          availableEnvironments={onMachines ? machines : []}
          {...(onMachines ? { onEnvironmentChange: noop } : {})}
          onEnvModeChange={noop}
          envMode={draftEnvMode ?? "local"}
          startFromOrigin={false}
          onStartFromOriginChange={noop}
          onComposerFocusRequest={noop}
          onOpenChanges={fixture.openChanges}
          onRunProjectScript={noop}
          onAddProjectScript={scriptResult}
          onUpdateProjectScript={scriptResult}
          onDeleteProjectScript={scriptResult}
          usage={{} as never}
          taskList={null}
        />
      </ChatCanvasContext>
    </RegistryContext.Provider>
  );
}

it("updates the draft base branch instead of checking out a previous worktree when forceNewWorktree is set", async () => {
  const worktreePath = "/work/repo/.t3/worktrees/prev";
  const draftId = DraftId.make("multi-model-draft");
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: worktreePath,
    hasServerThread: false,
    repo: {
      currentBranch: "t3/previous",
      refs: [
        { name: "t3/previous", current: true, isDefault: false, worktreePath },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
        { name: "main", current: false, isDefault: true, worktreePath: "/work/repo" },
      ],
    },
    draftId,
  });
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(threadRef.environmentId, ProjectId.make("project")),
    draftId,
  );
  store.setDraftThreadContext(draftId, {
    branch: "t3/previous",
    worktreePath,
    envMode: "worktree",
  });

  await using _screen = await render(
    <Panel
      fixture={fixture}
      draftId={draftId}
      draftEnvMode="worktree"
      worktreePath={worktreePath}
      isGitRepo
      offersWorkspaceModes
      forceNewWorktree
    />,
  );

  const branchTrigger = page.getByRole("combobox", { name: /^Branch:/ });
  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From t3/previous");
  await branchTrigger.click();
  await page.getByRole("option", { name: "feature", exact: true }).click();

  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From feature");
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
    branch: "feature",
    worktreePath: null,
    envMode: "worktree",
  });
});

it("opens uncommitted changes from a pinned checkout under a plain folder", async () => {
  using fixture = setup({
    workspaceRoot: "/work",
    folder: "/work",
    repo: { currentBranch: "five-circuits", refs: [] },
    workingTree: { insertions: 84, deletions: 2, files: ["viewer.c"] },
  });
  const repositoryPath = "/work/tracks";
  const status = vi.mocked(vcsEnvironment.status).mockClear();
  state.trackedFolders = ["/work/main", repositoryPath];
  const pins = useThreadRepositoryPinsStore.getState();
  pins.pin(threadRef, { repositoryPath, name: "tracks" });
  try {
    await using _screen = await render(<Panel fixture={fixture} worktreePath={null} />);
    const row = page.getByRole("group", { name: "Repository tracks" });
    await row.getByRole("button", { name: "tracks five-circuits", exact: true }).click();
    const changes = row.getByRole("button", { name: /^Changes/ });
    await expect.element(changes).toHaveAccessibleName(/84 additions, 2 deletions/);
    expect(
      status.mock.calls.some(
        ([{ input }]) => input.cwd === repositoryPath && input.includeRemote !== false,
      ),
    ).toBe(false);
    await changes.click();
    expect(fixture.openChanges).toHaveBeenCalledWith(repositoryPath, "unstaged");
  } finally {
    pins.unpin(threadRef, repositoryPath);
  }
});

it("names the Changes row's line counts in words for screen readers", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: {
      currentBranch: "feature",
      refs: [{ name: "feature", current: true, isDefault: false, worktreePath: "/work/repo" }],
    },
    workingTree: { insertions: 9_999, deletions: 10_000 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes.getByText("+9,999")).toBeVisible();
  await expect.element(changes.getByText("-10k")).toBeVisible();
  await expect.element(changes).toHaveAccessibleName(/9,?999 additions, 10,?000 deletions/);
});

it("keeps the message and left-out files of a commit that fails after you left the folder", async () => {
  const folder = "/work/failed-commit";
  const open = (currentBranch: string) =>
    setup({
      workspaceRoot: folder,
      folder,
      repo: { currentBranch, refs: [] },
      workingTree: { insertions: 2, deletions: 0, files: ["now.txt", "later.txt"] },
    });
  const openCommitDialog = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  };
  const gitActions = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <GitActionsControl
        target={{ key: folder, cwd: folder, name: "repo" }}
        threadRef={threadRef}
      />
    </RegistryContext.Provider>
  );
  const message = page.getByPlaceholder("Leave empty to auto-generate");

  using _before = open("feature");
  await using screen = await render(gitActions);
  await openCommitDialog();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("checkbox", { name: "Include later.txt" }).click();
  await message.fill("Explain the change");
  await page.getByRole("button", { name: "Commit on new branch", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();

  using toast = vi.spyOn(toastManager, "add");
  const { commitHook } = state;
  await screen.unmount();
  commitHook.resolve({ createdBranch: "new" });
  await vi.waitFor(() => expect(toast).toHaveBeenCalled());

  using _after = open("new");
  await using _returned = await render(gitActions);
  await openCommitDialog();
  await expect.element(message).toHaveValue("Explain the change");
  await expect.element(page.getByText("Excluded", { exact: true })).toBeInTheDocument();

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();
  await openCommitDialog();
  await expect.element(message).toHaveValue("");
});

it("lists a linked issue when the project root is not a repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    issues: [
      decodeIssueLink({
        tracker: "jira",
        host: "example.atlassian.net",
        scope: "PROJ",
        key: "PROJ-7",
        projectId: "project",
        url: "https://example.atlassian.net/browse/PROJ-7",
        source: "agent",
        linkedAt: "2026-12-10T00:00:00.000Z",
        displayKey: "PROJ-7",
        title: "Linked from a plain folder",
      }),
    ],
  });

  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }))
    .toBeInTheDocument();
});

it("gives screen readers the context row's details in its name, on an element with a role", async () => {
  await using _screen = await render(
    <ThreadDetailsContext
      usage={{
        usedTokens: 91_325,
        maxTokens: 1_000_000,
        usedPercentage: 9.1325,
        remainingTokens: 908_675,
        remainingPercentage: 90.8675,
        inputTokens: 91_273,
        cachedInputTokens: 90_810,
        outputTokens: 52,
        autoCompactThreshold: 967_000,
        updatedAt: "2026-12-24T00:00:00.000Z",
      }}
    />,
  );

  const row = page.getByLabelText(/^Context: 9% used/);
  // NVDA browse mode ignores the name of an element without a role.
  await expect.element(row).toHaveAttribute("role");
  await expect.element(row).toHaveAccessibleName(/cached.*output.*compact/i);
});

it("lists workstream tasks claimed by the thread as read-only links without manual action controls", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
  });
  state.dockyardSignedIn = true;
  state.claimedTasks = [
    {
      workstreamId: "ws_hotbed",
      workstreamTitle: "Hotbed Fixer",
      workstreamTeamSlug: null,
      failingCheckCount: 0,
      totalCheckCount: 0,
      passingCheckCount: 0,
      item: {
        id: "task_1",
        workstreamId: "ws_hotbed",
        kind: "task",
        title: "Deprecate builtin hotbed-reviews skill in favor of D7 reviews",
        body: "",
        status: "in_progress",
        author: { userId: "usr_1", displayName: "Ramon", avatarUrl: null },
        claim: {
          userId: "usr_1",
          displayName: "Ramon",
          avatarUrl: null,
          claimedAt: 1_700_000_000_000,
          expiresAt: null,
          linkedThreadId: "thread",
          linkedEnvironmentId: "environment",
        },
      },
    },
    {
      workstreamId: "ws_hotbed",
      workstreamTitle: "Hotbed Fixer",
      workstreamTeamSlug: null,
      failingCheckCount: 0,
      totalCheckCount: 0,
      passingCheckCount: 0,
      item: {
        id: "task_2",
        workstreamId: "ws_hotbed",
        kind: "task",
        title: "Fix retry loop in workspace setup",
        body: "",
        status: "review",
        author: { userId: "usr_1", displayName: "Ramon", avatarUrl: null },
        claim: {
          userId: "usr_1",
          displayName: "Ramon",
          avatarUrl: null,
          claimedAt: 1_700_000_001_000,
          expiresAt: null,
          linkedThreadId: "thread",
          linkedEnvironmentId: "environment",
        },
      },
    },
  ];

  document.documentElement.classList.add("dark");
  try {
    await using _screen = await render(<Panel fixture={fixture} />);

    await expect.element(page.getByText("Workstream tasks", { exact: true })).toBeVisible();

    const firstLink = page.getByRole("link", {
      name: /Deprecate builtin hotbed-reviews skill/,
    });
    await expect.element(firstLink).toHaveAttribute("href", "/workstreams/ws_hotbed?item=task_1");
    expect(firstLink.element().textContent).toContain("Hotbed Fixer");
    expect(firstLink.element().textContent).toContain("In progress");

    const secondLink = page.getByRole("link", {
      name: /Fix retry loop in workspace setup/,
    });
    await expect.element(secondLink).toHaveAttribute("href", "/workstreams/ws_hotbed?item=task_2");
    expect(secondLink.element().textContent).toContain("In review");

    // No manual Mark done / Release / Outcome note actions exist in the panel.
    await expect.element(page.getByRole("button", { name: /Mark done/i })).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: /Release/i })).not.toBeInTheDocument();
    await expect.element(page.getByPlaceholder(/outcome note/i)).not.toBeInTheDocument();
  } finally {
    document.documentElement.classList.remove("dark");
  }
});

it("shows Hotbed Commands with a grace window for recently completed commands and an expandable Completed list with Show more", async () => {
  const now = Date.parse("2026-12-30T08:00:00.000Z");
  using _timers = fakeTimers();
  vi.setSystemTime(now);
  const olderCompleted = Array.from({ length: 8 }, (_, index) => ({
    id: `older-${index + 1}`,
    description: `Older build ${index + 1}`,
    state: (index === 0 ? "failed" : "succeeded") as "failed" | "succeeded",
    exitCode: index === 0 ? 1 : 0,
    node: "ubu2",
    startedAt: now - 120_000 - index * 10_000,
    endedAt: now - 100_000 - index * 10_000,
    cockpitUrl: `https://hotbed.semistrict.com/commands/older-${index + 1}`,
  }));

  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    hotbedCommands: {
      sessionId: "noble-swift",
      cockpitUrl: "https://hotbed.semistrict.com/sessions/noble-swift",
      commands: [
        {
          id: "live-1",
          description: "Full go race tests",
          state: "running",
          node: "ubu2",
          startedAt: now - 30_000,
          cockpitUrl: "https://hotbed.semistrict.com/commands/live-1",
        },
      ],
      completedCommands: [
        {
          id: "just-done",
          description: "Verify warm-root storage",
          state: "succeeded",
          exitCode: 0,
          node: "ubu2",
          startedAt: now - 25_000,
          endedAt: now - 2_000,
          cockpitUrl: "https://hotbed.semistrict.com/commands/just-done",
        },
        ...olderCompleted,
      ],
    },
  });

  await using _screen = await render(<Panel fixture={fixture} />);

  await expect.element(page.getByText("Hotbed Commands", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Full go race tests")).toBeVisible();
  // Recently completed command stays visible directly in the top list without a stop button.
  await expect.element(page.getByText("Verify warm-root storage")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Stop Hotbed command live-1" }))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Stop Hotbed command just-done" }))
    .not.toBeInTheDocument();

  // Older completed commands are tucked behind the collapsed Completed row with count & failed badge.
  const completedToggle = page.getByRole("button", { name: /^Completed/ });
  await expect.element(completedToggle).toHaveAttribute("aria-expanded", "false");
  expect(completedToggle.element().textContent).toContain("1 failed");
  expect(completedToggle.element().textContent).toContain("8");
  await expect.element(page.getByText("Older build 1")).not.toBeInTheDocument();

  // Expanding shows the first 6 completed commands and a Show 2 more control.
  await completedToggle.click();
  await expect.element(completedToggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("Older build 1")).toBeVisible();
  await expect.element(page.getByText("Older build 6")).toBeVisible();
  await expect.element(page.getByText("Older build 7")).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Show 2 more" }).click();
  await expect.element(page.getByText("Older build 7")).toBeVisible();
  await expect.element(page.getByText("Older build 8")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Show .* more/ })).not.toBeInTheDocument();

  // Once the grace window expires, the recently completed command moves into the Completed list.
  await completedToggle.click();
  await expect.element(completedToggle).toHaveAttribute("aria-expanded", "false");
  vi.advanceTimersByTime(14_000);
  await expect.element(page.getByText("Verify warm-root storage")).not.toBeInTheDocument();
  expect(completedToggle.element().textContent).toContain("9");
});
