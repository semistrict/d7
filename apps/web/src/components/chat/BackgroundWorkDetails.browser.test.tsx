import "~/index.css";
import { EnvironmentId, NodeId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { workstreamWatchHoldId } from "@t3tools/contracts/workstreams";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import type { HotbedThreadCommandsResult } from "@t3tools/contracts/hotbed";
import { EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => true,
  CommandOutputPanel: () => <div>Command output stream</div>,
}));
const commandOutput = (text: string) =>
  Atom.make(
    AsyncResult.success<CommandOutputView, never>({
      output: { ...EMPTY_TERMINAL_OUTPUT, text },
      running: true,
    }),
  );
let commandOutputAtom = commandOutput("");
let hotbedEnabled = false;
let hotbedCommandsAtom: Atom.Atom<AsyncResult.AsyncResult<HotbedThreadCommandsResult, never>> =
  Atom.make(AsyncResult.initial<HotbedThreadCommandsResult, never>());
let hotbedConnected = false;
const openHotbedUrlSpy = vi.fn();
vi.mock(import("../../hooks/useOpenHotbedUrl"), () => ({
  useOpenHotbedUrl: () => ({
    openHotbedUrl: openHotbedUrlSpy,
    openExternalUrl: vi.fn(),
  }),
}));
vi.mock(import("../../state/presentation"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationAtom: (() =>
        Atom.make(
          hotbedConnected
            ? { connection: { phase: "connected" } }
            : { connection: { phase: "disconnected" } },
        )) as unknown as typeof actual.environmentPresentations.presentationAtom,
    },
  };
});
vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() =>
        Atom.make({
          environment: { capabilities: { hotbedCommands: hotbedEnabled } },
        })) as unknown as typeof actual.serverEnvironment.configValueAtom,
      hotbedThreadCommands: (() =>
        hotbedCommandsAtom) as typeof actual.serverEnvironment.hotbedThreadCommands,
      stopHotbedCommand: {
        ...actual.serverEnvironment.stopHotbedCommand,
        permissionAtom: (() =>
          Atom.make(true)) as typeof actual.serverEnvironment.stopHotbedCommand.permissionAtom,
      },
    },
  };
});
vi.mock(import("../../state/orchestration"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      v2: { ...actual.orchestrationEnvironment.v2, commandOutput: () => commandOutputAtom },
    },
  };
});

import { render } from "../../../test/render";
import { backgroundWorkNowItems } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

it("offers to open a subagent running in a linked environment", async () => {
  const remoteItemId = TurnItemId.make("subagent-item-1");
  await using screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("mac"),
          threadId: ThreadId.make("parent"),
          locale: undefined,
          tasks: [
            {
              taskId: "remote-task",
              itemId: remoteItemId,
              kind: "subagent",
              description: "Implement Anzen",
            },
          ],
          turnItems: [
            {
              id: remoteItemId,
              threadId: ThreadId.make("parent"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: "Implement Anzen",
              startedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              type: "subagent",
              subagentId: NodeId.make("subagent-1"),
              origin: "app_owned",
              driver: ProviderDriverKind.make("remote"),
              providerInstanceId: ProviderInstanceId.make("remote"),
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("boat"),
                threadId: ThreadId.make("remote-child"),
                label: "Boat",
              },
              prompt: "",
              result: null,
            },
          ],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).background
      }
    />,
  );
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await expect.element(details.getByRole("heading", { name: "Subagents" })).toBeVisible();
  const agent = details.getByRole("button", { name: "Open subagent: Implement Anzen" });
  await expect.element(agent.getByText("Running")).toBeVisible();
  await screen.getByRole("button", { name: "Hide", exact: true }).click();
  await expect.element(details).not.toBeInTheDocument();
});

it("offers Details for a task the line already shows only when the line is cut off", async () => {
  const view = (width: number) => (
    <div style={{ width }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={
          backgroundWorkNowItems({
            environmentId: EnvironmentId.make("test"),
            threadId: ThreadId.make("thread"),
            locale: undefined,
            tasks: [
              {
                taskId: "shell-task",
                itemId: TurnItemId.make("shell-item"),
                kind: "command",
                description: "sleep 600 && echo done",
                command: "sleep 600 && echo done",
                awaited: true,
              },
            ],
            // A running command whose output can stream, as OpenCode reports a background shell.
            turnItems: [
              {
                id: TurnItemId.make("shell-item"),
                threadId: ThreadId.make("thread"),
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "running",
                title: null,
                startedAt: null,
                completedAt: null,
                updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
                type: "command_execution",
                input: "sleep 600 && echo done",
              },
            ],
            stopDisabled: false,
            stopping: false,
            onStop: async () => undefined,
            onOpenThread: () => undefined,
          }).background
        }
      />
    </div>
  );
  await using screen = await render(view(600));
  await expect.element(page.getByText("Waiting · sleep 600 && echo done")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Details", exact: true }))
    .not.toBeInTheDocument();

  await screen.rerender(view(160));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await expect.element(details.getByText("sleep 600 && echo done")).toBeVisible();
  await screen.getByRole("button", { name: "Hide", exact: true }).click();

  // Once the command prints, Details shows its output even when the line fits.
  commandOutputAtom = commandOutput("ready\n");
  await screen.rerender(view(600));
  commandOutputAtom = commandOutput("");
  await screen.rerender(view(601));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(details.getByText("Waiting")).toBeVisible();
  await expect.element(details.getByText("Command output stream")).toBeVisible();
});

it("keeps the ticking timer out of the alert that says a task waits on you", async () => {
  await using _screen = await render(
    <ThreadNow
      work={null}
      goal={null}
      attention={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make("thread"),
          locale: "en",
          tasks: [
            {
              taskId: "sign-in",
              itemId: TurnItemId.make("sign-in-item"),
              kind: "command",
              description: "Wait for sign-in",
              awaited: true,
              needsUserAction: true,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("sign-in-item"),
              threadId: ThreadId.make("thread"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: {
                driver: ProviderDriverKind.make("claudeAgent"),
                nativeId: "sign-in",
                strength: "strong",
              },
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              type: "command_execution",
              input: "wait-for-sign-in",
            },
          ],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).userAction
      }
    />,
  );
  await expect
    .element(page.getByRole("alert").getByText("Waiting on you", { exact: false }))
    .toBeVisible();
  const timer = page.getByText(/^\d.*[dhms]$/);
  await expect.element(timer).toBeVisible();
  // Every tick inside an alert is announced again.
  expect(timer.element().closest("[aria-live], [role]")?.getAttribute("role")).not.toBe("alert");
});

it("always shows Details and opens a watched thread from the bar or Details panel", async () => {
  const onOpenThread = vi.fn();
  const watchedThreadId = ThreadId.make("watched-runner");
  const environmentId = EnvironmentId.make("mac");
  await using screen = await render(
    <div style={{ width: 720 }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={
          backgroundWorkNowItems({
            environmentId,
            threadId: ThreadId.make("parent"),
            locale: "en",
            tasks: [
              {
                taskId: `thread-watch:thread:${watchedThreadId}`,
                kind: "monitor",
                description: "Watching thread First-class L0 Falsim runner",
                awaited: true,
              },
            ],
            turnItems: [],
            stopDisabled: false,
            stopping: false,
            onStop: async () => undefined,
            onOpenThread,
          }).background
        }
      />
    </div>,
  );

  // Clicking the watched thread directly in the waiting line opens it.
  await screen.getByRole("button", { name: "First-class L0 Falsim runner", exact: true }).click();
  expect(onOpenThread).toHaveBeenCalledWith(watchedThreadId, environmentId, "primary");

  // Details button is visible even when the line fits and opens the watched thread row.
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await details.getByRole("button", { name: "First-class L0 Falsim runner" }).click();
  expect(onOpenThread).toHaveBeenCalledTimes(2);
});

it("shows Details and clickable thread and workstream links for a workstream launch watch hold", async () => {
  const onOpenThread = vi.fn();
  const onOpenWorkstream = vi.fn();
  const launchedThreadId = ThreadId.make("falsim-sdk-thread");
  const environmentId = EnvironmentId.make("mac");
  const remoteEnvId = EnvironmentId.make("linux-box");
  await using screen = await render(
    <div style={{ width: 720 }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={
          backgroundWorkNowItems({
            environmentId,
            threadId: ThreadId.make("parent"),
            locale: "en",
            tasks: [
              {
                taskId: `thread-watch:hold:${workstreamWatchHoldId("ws_falsim123", "gen1")}`,
                kind: "monitor",
                description:
                  "Watching 1 launched thread in Falsim TS SDK types & CladeFS Vitest harness",
                awaited: true,
                watchedThreads: [
                  {
                    threadId: launchedThreadId,
                    environmentId: remoteEnvId,
                    title: "Export TS wire-spec/report types",
                  },
                ],
              },
            ],
            turnItems: [],
            stopDisabled: false,
            stopping: false,
            onStop: async () => undefined,
            onOpenThread,
            onOpenWorkstream,
          }).background
        }
      />
    </div>,
  );

  // Clicking the thread count or workstream name directly in the bar opens them.
  // Cross-environment watched threads omit intent so useThreadLifecycle checks linked reachability.
  await screen.getByRole("button", { name: "1 launched thread", exact: true }).click();
  expect(onOpenThread).toHaveBeenCalledWith(launchedThreadId, remoteEnvId, undefined);
  await screen
    .getByRole("button", { name: "Falsim TS SDK types & CladeFS Vitest harness", exact: true })
    .click();
  expect(onOpenWorkstream).toHaveBeenCalledWith("ws_falsim123");

  // Details button is visible even when the line fits and lists the watched thread + workstream.
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await expect.element(details.getByText("Watching 1 launched thread")).toBeVisible();
  await details.getByRole("button", { name: "Export TS wire-spec/report types" }).click();
  expect(onOpenThread).toHaveBeenCalledTimes(2);
  await details
    .getByRole("button", { name: "Falsim TS SDK types & CladeFS Vitest harness", exact: true })
    .click();
  expect(onOpenWorkstream).toHaveBeenCalledTimes(2);
});

it("still offers Details for a workstream watch hold without embedded thread targets", async () => {
  const onOpenWorkstream = vi.fn();
  await using screen = await render(
    <div style={{ width: 720 }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={
          backgroundWorkNowItems({
            environmentId: EnvironmentId.make("mac"),
            threadId: ThreadId.make("parent"),
            locale: "en",
            tasks: [
              {
                taskId: `thread-watch:hold:${workstreamWatchHoldId("ws_legacy", "gen1")}`,
                kind: "monitor",
                description: "Watching workstream Nightly rollout",
                awaited: true,
              },
            ],
            turnItems: [],
            stopDisabled: false,
            stopping: false,
            onStop: async () => undefined,
            onOpenThread: () => undefined,
            onOpenWorkstream,
          }).background
        }
      />
    </div>,
  );

  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await details.getByRole("button", { name: /Open workstream/ }).click();
  expect(onOpenWorkstream).toHaveBeenCalledWith("ws_legacy");
});

it("keeps cloud hold threads non-clickable when environmentId is unknown", async () => {
  const onOpenThread = vi.fn();
  await using screen = await render(
    <div style={{ width: 720 }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={
          backgroundWorkNowItems({
            environmentId: EnvironmentId.make("mac"),
            threadId: ThreadId.make("parent"),
            locale: "en",
            tasks: [
              {
                taskId: `thread-watch:hold:${workstreamWatchHoldId("ws_unknown_env", "gen1")}`,
                kind: "monitor",
                description: "Watching 1 launched thread in Unknown env workstream",
                awaited: true,
                watchedThreads: [
                  {
                    threadId: ThreadId.make("remote-no-env"),
                    title: "Thread without environment",
                  },
                ],
              },
            ],
            turnItems: [],
            stopDisabled: false,
            stopping: false,
            onStop: async () => undefined,
            onOpenThread,
            onOpenWorkstream: () => undefined,
          }).background
        }
      />
    </div>,
  );

  await expect
    .element(screen.getByRole("button", { name: "1 launched thread", exact: true }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await expect.element(details.getByText("Thread without environment")).toBeVisible();
  await expect
    .element(details.getByRole("button", { name: "Thread without environment" }))
    .not.toBeInTheDocument();
  expect(onOpenThread).not.toHaveBeenCalled();
});

it("always shows Details and live Hotbed command progress for a Hotbed d7_select watch", async () => {
  hotbedEnabled = true;
  hotbedConnected = true;
  openHotbedUrlSpy.mockClear();
  const startedAt = Date.parse("2027-01-01T08:30:00.000Z");
  hotbedCommandsAtom = Atom.make(
    AsyncResult.success<HotbedThreadCommandsResult, never>({
      sessionId: "swift-coral",
      cockpitUrl: "https://hotbed.semistrict.com/sessions/swift-coral",
      commands: [
        {
          id: "build-exploratio-hzm3",
          description: "Full bazel test and clippy check",
          state: "running",
          node: "ubu2",
          startedAt,
          progress: { status: "Building", done: 1557, total: 1561 },
          cockpitUrl: "https://hotbed.semistrict.com/commands/build-exploratio-hzm3",
        },
      ],
      completedCommands: [],
    }),
  );
  try {
    await using screen = await render(
      <div style={{ width: 760 }}>
        <ThreadNow
          attention={null}
          goal={null}
          work={
            backgroundWorkNowItems({
              environmentId: EnvironmentId.make("ubu1"),
              threadId: ThreadId.make("parent"),
              locale: "en",
              tasks: [
                {
                  taskId: "thread-watch:mcp:watch-hotbed-1",
                  kind: "monitor",
                  description: "Hotbed · build-exploratio-hzm3",
                  awaited: true,
                },
              ],
              turnItems: [],
              stopDisabled: false,
              stopping: false,
              onStop: async () => undefined,
              onOpenThread: () => undefined,
            }).background
          }
        />
      </div>,
    );

    // The waiting bar upgrades to the live title, progress, and clickable Cockpit link.
    await screen.getByRole("button", { name: "Full bazel test and clippy check" }).click();
    expect(openHotbedUrlSpy).toHaveBeenCalledWith(
      "https://hotbed.semistrict.com/commands/build-exploratio-hzm3",
      expect.anything(),
    );

    // Details is always shown even when the line fits, and opens the full Hotbed command row.
    await screen.getByRole("button", { name: "Details", exact: true }).click();
    const details = page.getByRole("region", { name: "Background work" });
    await expect
      .element(details.getByRole("heading", { name: "Watching 1 Hotbed command" }))
      .toBeVisible();
    await expect.element(details.getByText("Full bazel test and clippy check")).toBeVisible();
    await expect.element(details.getByText("1557/1561")).toBeVisible();
    await expect
      .element(details.getByRole("button", { name: "Stop Hotbed command build-exploratio-hzm3" }))
      .toBeInTheDocument();
  } finally {
    hotbedEnabled = false;
    hotbedConnected = false;
    hotbedCommandsAtom = Atom.make(AsyncResult.initial<HotbedThreadCommandsResult, never>());
  }
});

it("always shows Details for Hotbed fallback, timer, MCP event, and empty group watches", async () => {
  const futureAt = "2027-01-01T09:00:00.000Z";
  await using screen = await render(
    <div style={{ width: 760 }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={
          backgroundWorkNowItems({
            environmentId: EnvironmentId.make("ubu1"),
            threadId: ThreadId.make("parent"),
            locale: "en",
            tasks: [
              {
                taskId: "thread-watch:mcp:hb-fallback",
                kind: "monitor",
                description: "Hotbed · build-exploratio-hzm3",
                awaited: true,
              },
              {
                taskId: "thread-watch:mcp:timer-1",
                kind: "monitor",
                description: `Timer · ${futureAt}`,
                awaited: true,
              },
              {
                taskId: "thread-watch:mcp:mcp-1",
                kind: "monitor",
                description: "sentry · new_issue · rate limited",
                awaited: true,
              },
              {
                taskId: "thread-watch:group:grp-1",
                kind: "monitor",
                description: "Watching group Release train",
                awaited: true,
              },
            ],
            turnItems: [],
            stopDisabled: false,
            stopping: false,
            onStop: async () => undefined,
            onOpenThread: () => undefined,
          }).background
        }
      />
    </div>,
  );

  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await expect
    .element(details.getByRole("heading", { name: "Watching 1 Hotbed command" }))
    .toBeVisible();
  await expect.element(details.getByText("build-exploratio-hzm3")).toBeVisible();
  await expect.element(details.getByRole("heading", { name: "Watching 1 timer" })).toBeVisible();
  await expect
    .element(details.getByRole("heading", { name: "Watching 1 MCP event" }))
    .toBeVisible();
  await expect.element(details.getByText("sentry · new_issue")).toBeVisible();
  await expect.element(details.getByText("rate limited")).toBeVisible();
  await expect
    .element(details.getByRole("heading", { name: "Watching 1 thread group" }))
    .toBeVisible();
  await expect.element(details.getByText("Release train")).toBeVisible();
});
