import { useState } from "react";
import type { AnyRouter } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { useLiveVoiceStore } from "../../liveVoice/liveVoiceStore";
import {
  executeClientRealtimeTool,
  type LiveVoiceRouteContext,
} from "../../liveVoice/uiController";
import { LiveVoiceCallPanel } from "./LiveVoiceCallPanel";
import { LiveVoiceCanvasOverlay } from "./LiveVoiceCanvasOverlay";
import { LiveVoiceSpotlight } from "./LiveVoiceSpotlight";
import { LiveVoiceVisualCard } from "./LiveVoiceVisualCard";

const FIXED_EPOCH = 1_700_000_000_000;

const mockRouter = {
  navigate: vi.fn(async () => undefined),
} as unknown as AnyRouter;

const routeContext: LiveVoiceRouteContext = {
  pathname: "/local/thread-1",
  environmentId: null,
  projectId: null,
  projectTitle: "t3code",
  threadId: null,
  threadTitle: "Realtime Voice Orb",
};

function acquireLiveVoiceStore(): Disposable {
  useLiveVoiceStore.getState().resetSession();
  useLiveVoiceStore.setState({ visuals: [], activeVisualId: null, transcript: [] });
  return {
    [Symbol.dispose]() {
      useLiveVoiceStore.getState().resetSession();
      useLiveVoiceStore.setState({ visuals: [], activeVisualId: null, transcript: [] });
    },
  };
}

it("points to UI elements, glides the orb, scrolls containers, and interacts with buttons", async () => {
  using _store = acquireLiveVoiceStore();
  await page.viewport(1280, 800);
  const onDeployClick = vi.fn();
  await using _screen = await render(
    <div>
      <main data-chat-messages style={{ height: 220, overflowY: "auto", width: 500 }}>
        <div style={{ height: 1400 }}>
          <button type="button" onClick={onDeployClick}>
            Deploy Preview
          </button>
        </div>
      </main>
      <LiveVoiceSpotlight />
    </div>,
  );

  const inspectRes = await executeClientRealtimeTool(
    "get_ui_context",
    {},
    { router: mockRouter, getRouteContext: () => routeContext },
  );
  expect(inspectRes.ok).toBe(true);
  const inspected = inspectRes.result as {
    scrollRegions: Array<{ targetId: string; region: string }>;
    accessibilityTree: string;
    nodeCount: number;
  };
  expect(inspected.scrollRegions.length).toBeGreaterThan(0);
  expect(inspected.nodeCount).toBeGreaterThan(0);
  expect(inspected.accessibilityTree).toContain('button "Deploy Preview"');
  const deployRefMatch = /button "Deploy Preview" \[ref=(ui-\d+)\]/.exec(
    inspected.accessibilityTree,
  );
  expect(deployRefMatch?.[1]).toBeTruthy();

  await act(async () => {
    const pointed = await executeClientRealtimeTool(
      "point_to_element",
      {
        target: deployRefMatch![1]!,
        label: "Click here to ship",
        sublabel: "Opens preview deployment",
      },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(pointed.ok).toBe(true);
  });
  await expect.element(page.getByText("Click here to ship")).toBeVisible();
  await expect.element(page.getByText("Opens preview deployment")).toBeVisible();

  await act(async () => {
    const scrolled = await executeClientRealtimeTool(
      "scroll_ui",
      { region: "chat", direction: "down", amount: "page" },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(scrolled.ok).toBe(true);
  });
  expect(useLiveVoiceStore.getState().mood).toBe("focused");

  await act(async () => {
    const clicked = await executeClientRealtimeTool(
      "interact_ui",
      { action: "click", target: "Deploy Preview" },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(clicked.ok).toBe(true);
  });
  expect(onDeployClick).toHaveBeenCalledTimes(1);
  expect(useLiveVoiceStore.getState().ripple).not.toBeNull();

  await act(async () => {
    await executeClientRealtimeTool(
      "clear_spotlight",
      {},
      { router: mockRouter, getRouteContext: () => routeContext },
    );
  });
  await expect.element(page.getByText("Click here to ship")).not.toBeInTheDocument();
});

it("renders interactive HTML diagrams, code cards, and boards and switches between them", async () => {
  using _store = acquireLiveVoiceStore();
  await page.viewport(1280, 800);
  await using _screen = await render(<LiveVoiceVisualCard />);

  await act(async () => {
    const res = await executeClientRealtimeTool(
      "show_visual",
      {
        kind: "html",
        title: "WebRTC Flow",
        subtitle: "Audio + Tool DataChannel",
        html: `<svg viewBox="0 0 200 60"><rect width="200" height="60" rx="8" fill="#6366f1"/><text x="100" y="35" text-anchor="middle" fill="#fff">Live Orb</text></svg>`,
      },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(res.ok).toBe(true);
  });

  await expect.element(page.getByText("WebRTC Flow")).toBeVisible();
  const iframe = document.querySelector<HTMLIFrameElement>('iframe[title="WebRTC Flow"]');
  expect(iframe).not.toBeNull();
  expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");

  await act(async () => {
    const boardRes = await executeClientRealtimeTool(
      "show_visual",
      {
        kind: "board",
        title: "Workspace Checklist",
        items: [
          { label: "Server SDP broker", value: "Ready", status: "done" },
          { label: "Spatial orb pointing", value: "Active", status: "active" },
        ],
      },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(boardRes.ok).toBe(true);
  });

  await expect.element(page.getByText("Workspace Checklist")).toBeVisible();
  await expect.element(page.getByText("Server SDP broker")).toBeVisible();
  await expect.element(page.getByText("2/2")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Previous visual" }));
  await expect.element(page.getByText("WebRTC Flow")).toBeVisible();
});

it("switches between compact drawer and phone call view with live transcript and tool cards", async () => {
  using _store = acquireLiveVoiceStore();
  await page.viewport(1280, 800);
  useLiveVoiceStore.getState().setPhase("active", {
    model: "gpt-live-1.2",
    voice: "marin",
    supportsVideo: true,
  });
  useLiveVoiceStore.getState().setPanelMode("drawer");
  useLiveVoiceStore.getState().appendTranscript({
    id: "u1",
    kind: "user",
    text: "Show me what changed in git",
    createdAt: FIXED_EPOCH,
  });
  useLiveVoiceStore.getState().appendTranscript({
    id: "t1",
    kind: "tool",
    name: "git_status",
    summary: "git_status",
    status: "done",
    createdAt: FIXED_EPOCH + 1000,
  });
  useLiveVoiceStore.getState().appendTranscript({
    id: "a1",
    kind: "assistant",
    text: "You have three modified files on main, let me pop up a quick summary.",
    createdAt: FIXED_EPOCH + 2000,
  });

  await using _screen = await render(<LiveVoiceCallPanel />);
  await expect.element(page.getByText("Show me what changed in git")).toBeVisible();
  await expect.element(page.getByText("git_status")).toBeVisible();
  await expect.element(page.getByText(/three modified files/i)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Share screen with Orb" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Share camera with Orb" })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Expanded view" }));
  expect(useLiveVoiceStore.getState().panelMode).toBe("phone");
  await expect.element(page.getByRole("button", { name: "Compact view" })).toBeVisible();
});

it("captures full displayed accessibility tree with states, masked secrets, dialogs, and scopes", async () => {
  using _store = acquireLiveVoiceStore();
  await page.viewport(1280, 800);
  await using _screen = await render(
    <div>
      <nav aria-label="Workspace sidebar">
        <a href="/thread/1" aria-current="page">
          Active thread
        </a>
      </nav>
      <main>
        <h1>Deployment Console</h1>
        <div role="log" aria-label="Build output">
          <article>Build succeeded with 0 warnings.</article>
        </div>
        <label htmlFor="api-secret">API Token</label>
        <input id="api-secret" type="password" defaultValue="super-secret-value" />
        <button type="button" role="switch" aria-checked="true">
          Auto deploy
        </button>
        <button type="button" disabled>
          Archive
        </button>
        <div aria-hidden="true">Hidden screen reader noise</div>
        <div data-live-voice-root>Orb self UI should be excluded</div>
      </main>
      <div role="dialog" aria-modal="true" aria-label="Confirm Release">
        <p>Ship v2.0 to production?</p>
        <button type="button">Confirm Ship</button>
      </div>
    </div>,
  );

  const mockRouter = { navigate: vi.fn() } as unknown as AnyRouter;
  const routeContext: LiveVoiceRouteContext = {
    pathname: "/env-1/thread-1",
    environmentId: null,
    projectId: null,
    projectTitle: null,
    threadId: null,
    threadTitle: null,
  };

  const fullRes = await executeClientRealtimeTool(
    "get_ui_context",
    {},
    { router: mockRouter, getRouteContext: () => routeContext },
  );
  expect(fullRes.ok).toBe(true);
  const full = fullRes.result as {
    accessibilityTree: string;
    openDialogs: string[];
  };
  expect(full.openDialogs).toEqual(["Confirm Release"]);
  expect(full.accessibilityTree).toContain('navigation "Workspace sidebar"');
  expect(full.accessibilityTree).toContain('link "Active thread"');
  expect(full.accessibilityTree).toContain("[current=page]");
  expect(full.accessibilityTree).toContain('heading "Deployment Console"');
  expect(full.accessibilityTree).toContain("[level=1]");
  expect(full.accessibilityTree).toContain("Build succeeded with 0 warnings.");
  expect(full.accessibilityTree).toContain('textbox "API Token"');
  expect(full.accessibilityTree).toContain("[masked]");
  expect(full.accessibilityTree).not.toContain("super-secret-value");
  expect(full.accessibilityTree).toContain('switch "Auto deploy"');
  expect(full.accessibilityTree).toContain("[checked]");
  expect(full.accessibilityTree).toContain('button "Archive"');
  expect(full.accessibilityTree).toContain("[disabled]");
  expect(full.accessibilityTree).not.toContain("Hidden screen reader noise");
  expect(full.accessibilityTree).not.toContain("Orb self UI should be excluded");

  const dialogRes = await executeClientRealtimeTool(
    "get_ui_context",
    { scope: "dialog" },
    { router: mockRouter, getRouteContext: () => routeContext },
  );
  expect(dialogRes.ok).toBe(true);
  const scoped = dialogRes.result as { accessibilityTree: string; scope: string };
  expect(scoped.scope).toBe("dialog");
  expect(scoped.accessibilityTree).toContain("Ship v2.0 to production?");
  expect(scoped.accessibilityTree).toContain('button "Confirm Ship"');
  expect(scoped.accessibilityTree).not.toContain("Workspace sidebar");
});

it("highlights text nodes, types into controlled inputs, senses what it obscures to move out of the way, and sketches with Rough.js", async () => {
  using _store = acquireLiveVoiceStore();
  await page.viewport(1280, 800);
  const onSubmitted = vi.fn();

  function PlaygroundHarness() {
    const [query, setQuery] = useState("");
    const [env, setEnv] = useState("dev");
    return (
      <div style={{ padding: 40, width: 640 }}>
        <h2>Release Notes</h2>
        <p>Latency dropped by 42ms after switching to zero-copy frames.</p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSubmitted(query);
          }}
        >
          <label htmlFor="filter-box">Search threads</label>
          <input
            id="filter-box"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter…"
          />
        </form>
        <label htmlFor="env-select">Target environment</label>
        <select id="env-select" value={env} onChange={(e) => setEnv(e.target.value)}>
          <option value="dev">Development</option>
          <option value="prod">Production</option>
        </select>
        <button
          type="button"
          style={{ position: "fixed", left: 160, top: 360, width: 140, height: 48 }}
        >
          Run Benchmarks
        </button>
        <div data-testid="state-echo">
          {query}|{env}
        </div>
        <LiveVoiceCanvasOverlay />
        <LiveVoiceSpotlight />
      </div>
    );
  }

  await using _screen = await render(<PlaygroundHarness />);

  // Place Orb directly on top of "Run Benchmarks" button (center ~ 230, 384)
  useLiveVoiceStore.getState().setOrbPosition(230, 384, false);

  const ctxRes = await executeClientRealtimeTool(
    "get_ui_context",
    {},
    { router: mockRouter, getRouteContext: () => routeContext },
  );
  expect(ctxRes.ok).toBe(true);
  const ctx = ctxRes.result as {
    accessibilityTree: string;
    orbSpatial: {
      obscuring: boolean;
      underneath: Array<{ ref: string; role: string; name: string }>;
      nearby: Array<{ ref: string; role: string; name: string }>;
      openSpots: Array<{ label: string; x: number; y: number; clear: boolean }>;
    };
  };

  // Orb knows it is sitting directly on top of "Run Benchmarks"
  expect(ctx.orbSpatial.obscuring).toBe(true);
  expect(ctx.orbSpatial.underneath.some((item) => item.name.includes("Run Benchmarks"))).toBe(true);
  expect(ctx.orbSpatial.openSpots.length).toBeGreaterThan(0);

  // Move out of the way and confirm it is no longer obscuring the button
  await act(async () => {
    const moved = await executeClientRealtimeTool(
      "move_orb",
      { anchor: "out-of-the-way", avoid: "Run Benchmarks" },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(moved.ok).toBe(true);
    const moveRes = moved.result as { obscuring: boolean; underneath: Array<{ name: string }> };
    expect(moveRes.underneath.some((item) => item.name.includes("Run Benchmarks"))).toBe(false);
    expect(moveRes.obscuring).toBe(false);
  });

  // Highlight a plain text paragraph via its [ref=ui-N] from the accessibility tree
  const textRefMatch = /text \[ref=(ui-\d+)\]: "Latency dropped by 42ms/.exec(
    ctx.accessibilityTree,
  );
  expect(textRefMatch?.[1]).toBeTruthy();
  await act(async () => {
    const pointed = await executeClientRealtimeTool(
      "point_to_element",
      { target: textRefMatch![1]!, label: "Ooh look at this win!" },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(pointed.ok).toBe(true);
  });
  await expect.element(page.getByText("Ooh look at this win!")).toBeVisible();

  // Type into controlled React input and submit
  await act(async () => {
    const typed = await executeClientRealtimeTool(
      "interact_ui",
      { action: "type", target: "Search threads", text: "wormhole", submit: true },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(typed.ok).toBe(true);
  });
  expect(onSubmitted).toHaveBeenCalledWith("wormhole");

  // Select dropdown option
  await act(async () => {
    const selected = await executeClientRealtimeTool(
      "interact_ui",
      { action: "select", target: "Target environment", text: "Production" },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(selected.ok).toBe(true);
  });
  await expect.element(page.getByTestId("state-echo")).toHaveTextContent("wormhole|prod");

  // Sketch on screen with Rough.js (circle + arrow from Orb + paw doodle)
  await act(async () => {
    const sketched = await executeClientRealtimeTool(
      "draw_on_screen",
      {
        strokes: [
          { shape: "circle", target: "Run Benchmarks", color: "gold", label: "Try this!" },
          { shape: "arrow", from: "orb", to: "Release Notes", color: "cyan" },
          { shape: "doodle", doodle: "paw", x: 0.75, y: 0.3, color: "orchid", fill: true },
        ],
      },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(sketched.ok).toBe(true);
  });

  const overlay = document.querySelector("[data-testid='live-voice-canvas-overlay']");
  expect(overlay).not.toBeNull();
  expect(overlay!.querySelectorAll("svg path").length).toBeGreaterThan(4);
  await expect.element(page.getByText("Try this!")).toBeVisible();

  // Drawing a large star doodle with explicit `size` scales across the screen instead of capping at 76px
  await act(async () => {
    const bigStar = await executeClientRealtimeTool(
      "draw_on_screen",
      {
        clearPrevious: true,
        shape: "doodle",
        doodle: "star",
        size: 0.5,
        color: "gold",
      },
      { router: mockRouter, getRouteContext: () => routeContext },
    );
    expect(bigStar.ok).toBe(true);
  });
  const starPath = document.querySelector(
    "[data-testid='live-voice-canvas-overlay'] svg path.live-voice-sketch-path",
  ) as SVGPathElement | null;
  expect(starPath).not.toBeNull();
  const starBox = starPath!.getBBox();
  expect(Math.max(starBox.width, starBox.height)).toBeGreaterThan(160);

  await act(async () => {
    await executeClientRealtimeTool(
      "clear_drawings",
      {},
      { router: mockRouter, getRouteContext: () => routeContext },
    );
  });
  expect(document.querySelector("[data-testid='live-voice-canvas-overlay']")).toBeNull();
});
