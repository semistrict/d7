// oxlint-disable-next-line effecttsgo/node-builtin-import -- Resolves preload.cjs beside the bundled Electron main entrypoint.
import * as NodePath from "node:path";

import type {
  DesktopLiveVoiceOrbAction,
  DesktopLiveVoiceOrbDragInput,
  DesktopLiveVoiceOrbExpressionFrame,
  DesktopLiveVoiceOrbExpressionTrack,
  DesktopLiveVoiceOrbMoveInput,
  DesktopLiveVoiceOrbPosition,
  DesktopLiveVoiceOrbState,
} from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import * as Electron from "electron";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import {
  createDesktopBlackHoleOverlayHtml,
  DESKTOP_BLACK_HOLE_CENTER_X,
  DESKTOP_BLACK_HOLE_CENTER_Y,
  DESKTOP_BLACK_HOLE_HEIGHT,
  DESKTOP_BLACK_HOLE_WIDTH,
} from "./blackHoleOverlayHtml.ts";
import { createDesktopOrbOverlayHtml, DESKTOP_ORB_WINDOW_SIZE } from "./orbOverlayHtml.ts";
import {
  createDesktopPanelOverlayHtml,
  DESKTOP_PANEL_COMPACT_HEIGHT,
  DESKTOP_PANEL_COMPACT_WIDTH,
  DESKTOP_PANEL_EXPANDED_HEIGHT,
  DESKTOP_PANEL_EXPANDED_WIDTH,
} from "./panelOverlayHtml.ts";

const SUMMON_ACCELERATOR = "CommandOrControl+Shift+L";
const HALF_WINDOW = DESKTOP_ORB_WINDOW_SIZE / 2;
const MAX_COAST_SPEED = 1400;
const SETTLE_SPEED = 5;
const BLACK_HOLE_CAPTURE_RADIUS = 88;
const BLACK_HOLE_PULL_RADIUS = 176;
const SWALLOW_DURATION_MS = 340;

export class DesktopLiveVoiceOrb extends Context.Service<
  DesktopLiveVoiceOrb,
  {
    readonly syncState: (state: DesktopLiveVoiceOrbState) => Effect.Effect<void>;
    readonly moveTo: (input: DesktopLiveVoiceOrbMoveInput) => Effect.Effect<void>;
    readonly express: (track: DesktopLiveVoiceOrbExpressionTrack) => Effect.Effect<void>;
    readonly isOrbSender: (senderId: number) => boolean;
    readonly handleOrbAction: (action: DesktopLiveVoiceOrbAction) => Effect.Effect<void>;
    readonly handleOrbSendText: (text: string) => Effect.Effect<void>;
    readonly handleOrbDrag: (input: DesktopLiveVoiceOrbDragInput) => void;
    readonly handleOrbInteractive: (interactive: boolean) => void;
  }
>()("@t3tools/desktop/liveVoice/DesktopLiveVoiceOrb") {}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function interpolateDesktopExpression(
  track: DesktopLiveVoiceOrbExpressionTrack,
  elapsedMs: number,
): {
  readonly x: number;
  readonly y: number;
  readonly frame: DesktopLiveVoiceOrbExpressionFrame;
  readonly done: boolean;
} {
  const frames = track.frames;
  const lastIdx = frames.length - 1;
  const u = Math.min(1, Math.max(0, elapsedMs / Math.max(1, track.durationMs)));
  const scaled = u * lastIdx;
  const i0 = Math.min(lastIdx, Math.floor(scaled));
  const i1 = Math.min(lastIdx, i0 + 1);
  const f = scaled - i0;
  const a = frames[i0]!;
  const b = frames[i1]!;
  return {
    x: lerpNum(a.x, b.x, f),
    y: lerpNum(a.y, b.y, f),
    frame: {
      hueShift: lerpNum(a.expr.hueShift, b.expr.hueShift, f),
      accentHueShift: lerpNum(a.expr.accentHueShift, b.expr.accentHueShift, f),
      saturation: lerpNum(a.expr.saturation, b.expr.saturation, f),
      glow: lerpNum(a.expr.glow, b.expr.glow, f),
      scale: lerpNum(a.expr.scale, b.expr.scale, f),
      stretchX: lerpNum(a.expr.stretchX, b.expr.stretchX, f),
      stretchY: lerpNum(a.expr.stretchY, b.expr.stretchY, f),
      tilt: lerpNum(a.expr.tilt, b.expr.tilt, f),
      lobes: f < 0.5 ? a.expr.lobes : b.expr.lobes,
      lobeDepth: lerpNum(a.expr.lobeDepth, b.expr.lobeDepth, f),
      lobeSpin: lerpNum(a.expr.lobeSpin, b.expr.lobeSpin, f),
      puffSpread: lerpNum(a.expr.puffSpread, b.expr.puffSpread, f),
      turbulence: lerpNum(a.expr.turbulence, b.expr.turbulence, f),
      coreScale: lerpNum(a.expr.coreScale, b.expr.coreScale, f),
      ringCount: f < 0.5 ? a.expr.ringCount : b.expr.ringCount,
      ringOpacity: lerpNum(a.expr.ringOpacity, b.expr.ringOpacity, f),
      ringTilt: lerpNum(a.expr.ringTilt, b.expr.ringTilt, f),
      sparkRate: lerpNum(a.expr.sparkRate, b.expr.sparkRate, f),
    },
    done: u >= 1,
  };
}

function defaultWindowPosition(): { x: number; y: number } {
  const workArea = Electron.screen.getPrimaryDisplay().workArea;
  return {
    x: Math.round(workArea.x + workArea.width - DESKTOP_ORB_WINDOW_SIZE + 28),
    y: Math.round(workArea.y + workArea.height - DESKTOP_ORB_WINDOW_SIZE + 8),
  };
}

function clampToNearestDisplay(
  x: number,
  y: number,
): {
  x: number;
  y: number;
  hitX: boolean;
  hitY: boolean;
} {
  const center = { x: Math.round(x + HALF_WINDOW), y: Math.round(y + HALF_WINDOW) };
  const workArea = Electron.screen.getDisplayNearestPoint(center).workArea;
  // Keep the orb core inside the visible workArea while allowing its soft glow to breathe near edges.
  const margin = 44;
  const minX = workArea.x + margin - HALF_WINDOW;
  const maxX = workArea.x + workArea.width - margin - HALF_WINDOW;
  const minY = workArea.y + margin - HALF_WINDOW;
  const maxY = workArea.y + workArea.height - margin - HALF_WINDOW;
  const clampedX = Math.min(Math.max(minX, x), maxX);
  const clampedY = Math.min(Math.max(minY, y), maxY);
  return {
    x: clampedX,
    y: clampedY,
    hitX: clampedX !== x,
    hitY: clampedY !== y,
  };
}

const make = Effect.gen(function* () {
  const hostPlatform = yield* HostProcess.Platform;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const configureFloatingWindow = (win: Electron.BrowserWindow) => {
    win.setAlwaysOnTop(true, hostPlatform === "darwin" ? "floating" : "normal");
    if (hostPlatform === "darwin") {
      // Electron's temporary UIElement transformation would remove T3 Code from the Dock and hide its main window.
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
  };

  let orbWindow: Electron.BrowserWindow | null = null;
  let orbReady = false;
  let panelWindow: Electron.BrowserWindow | null = null;
  let panelReady = false;
  let blackHoleWindow: Electron.BrowserWindow | null = null;
  let blackHoleReady = false;
  let blackHoleHideFiber: Fiber.Fiber<unknown, never> | null = null;
  let lastBlackHoleBounds: Electron.Rectangle | null = null;
  let lastPanelExpanded = false;
  let registeredAccelerator: string | null = null;
  let desiredAccelerator: string | null = SUMMON_ACCELERATOR;
  let disposed = false;
  let watchedMainWindow: Electron.BrowserWindow | null = null;

  let latestTranscript: DesktopLiveVoiceOrbState["transcript"] = [];
  let latestState: Omit<DesktopLiveVoiceOrbState, "transcript"> = {
    visible: false,
    phase: "idle",
    mood: "curious",
    activity: "idle",
    muted: false,
    userSpeaking: false,
    userSpeechConfirmed: false,
    inputLevel: 0,
    outputLevel: 0,
    bass: 0,
    mid: 0,
    treble: 0,
  };

  let posX = 0;
  let posY = 0;
  let hasPosition = false;
  let velX = 0;
  let velY = 0;
  let dragging = false;
  let dragStartMs = 0;
  let blackHoleSide: "left" | "right" = "left";
  let blackHoleArmed = true;
  let blackHoleProximity = 0;
  let blackHoleCaptured = false;
  let blackHolePullAngle = -Math.PI * 0.75;
  let swallowing = false;
  let swallowStartMs = 0;
  let swallowFromX = 0;
  let swallowFromY = 0;
  let swallowTargetX = 0;
  let swallowTargetY = 0;
  let suckProgress = 0;
  let grabOffsetX = HALF_WINDOW;
  let grabOffsetY = HALF_WINDOW;
  let glideTarget: { x: number; y: number } | null = null;
  let activeExpressionTrack: DesktopLiveVoiceOrbExpressionTrack | null = null;
  let activeExpressionStartMs = 0;
  let activeExpressionOffsetX = 0;
  let activeExpressionOffsetY = 0;
  let activeExpressionFrame: DesktopLiveVoiceOrbExpressionFrame | null = null;
  let physicsFiber: Fiber.Fiber<unknown, never> | null = null;
  let lastTickMs = 0;
  let lastPositionEmitMs = 0;
  let latestBlackHolePayload = {
    visible: false,
    proximity: 0,
    captured: false,
    swallowProgress: 0,
    pullAngle: -Math.PI * 0.75,
    warpFlare: false,
  };

  const emitPositionToMain = (force = false) => {
    if (disposed || !hasPosition) return;
    const now = performance.now();
    if (!force && now - lastPositionEmitMs < 100) return;
    lastPositionEmitMs = now;
    const screenX = Math.round(posX + HALF_WINDOW);
    const screenY = Math.round(posY + HALF_WINDOW);
    const isDragging = dragging;
    void runPromise(
      Effect.gen(function* () {
        const main = yield* electronWindow.main;
        if (Option.isNone(main) || main.value.isDestroyed()) return;
        const bounds = main.value.getContentBounds();
        const viewportX = screenX - bounds.x;
        const viewportY = screenY - bounds.y;
        const overMainWindow =
          main.value.isVisible() &&
          viewportX >= -40 &&
          viewportX <= bounds.width + 40 &&
          viewportY >= -40 &&
          viewportY <= bounds.height + 40;
        const payload: DesktopLiveVoiceOrbPosition = {
          viewportX,
          viewportY,
          screenX,
          screenY,
          overMainWindow,
          dragging: isDragging,
        };
        main.value.webContents.send(IpcChannels.LIVE_VOICE_ORB_POSITION_CHANNEL, payload);
      }),
    ).catch(() => undefined);
  };

  const pushRenderState = (options?: {
    readonly includeTranscript?: boolean;
    readonly targets?: "all" | "orb" | "panel";
  }) => {
    const targets = options?.targets ?? "all";
    const basePayload = {
      ...latestState,
      dragVx: velX,
      dragVy: velY,
      blackHolePull: blackHoleProximity,
      suckProgress,
      expression: activeExpressionFrame,
    };
    if (
      (targets === "all" || targets === "orb") &&
      orbWindow &&
      !orbWindow.isDestroyed() &&
      orbReady
    ) {
      try {
        orbWindow.webContents.send(IpcChannels.LIVE_VOICE_ORB_RENDER_STATE_CHANNEL, basePayload);
      } catch {
        // Ignore sends during window teardown.
      }
    }
    if (
      (targets === "all" || targets === "panel") &&
      panelWindow &&
      !panelWindow.isDestroyed() &&
      panelReady &&
      latestState.panelOpen
    ) {
      const panelPayload = options?.includeTranscript
        ? { ...basePayload, transcript: latestTranscript }
        : basePayload;
      try {
        panelWindow.webContents.send(IpcChannels.LIVE_VOICE_ORB_RENDER_STATE_CHANNEL, panelPayload);
      } catch {
        // Ignore sends during window teardown.
      }
    }
  };

  const computeBlackHoleBoundsForPoint = (
    point: { x: number; y: number },
    side: "left" | "right",
  ): Electron.Rectangle => {
    const workArea = Electron.screen.getDisplayNearestPoint(point).workArea;
    return {
      x: Math.round(
        side === "left"
          ? workArea.x + 14
          : workArea.x + workArea.width - DESKTOP_BLACK_HOLE_WIDTH - 14,
      ),
      y: Math.round(workArea.y + workArea.height - DESKTOP_BLACK_HOLE_HEIGHT - 10),
      width: DESKTOP_BLACK_HOLE_WIDTH,
      height: DESKTOP_BLACK_HOLE_HEIGHT,
    };
  };

  const pickOppositeBlackHoleSide = (point: { x: number; y: number }): "left" | "right" => {
    const workArea = Electron.screen.getDisplayNearestPoint(point).workArea;
    return point.x >= workArea.x + workArea.width / 2 ? "left" : "right";
  };

  const pushBlackHoleState = (state: {
    visible: boolean;
    proximity: number;
    captured: boolean;
    swallowProgress: number;
    pullAngle: number;
    warpFlare: boolean;
  }) => {
    latestBlackHolePayload = state;
    if (blackHoleWindow && !blackHoleWindow.isDestroyed() && blackHoleReady) {
      try {
        blackHoleWindow.webContents.send(IpcChannels.LIVE_VOICE_ORB_RENDER_STATE_CHANNEL, state);
      } catch {
        // Ignore sends during teardown.
      }
    }
  };

  const cancelBlackHoleHide = () => {
    if (blackHoleHideFiber !== null) {
      const running = blackHoleHideFiber;
      blackHoleHideFiber = null;
      runFork(Fiber.interrupt(running));
    }
  };

  const scheduleHideBlackHole = (delayMs: number, warpFlare = false) => {
    cancelBlackHoleHide();
    pushBlackHoleState({
      visible: false,
      proximity: 0,
      captured: false,
      swallowProgress: warpFlare ? 1 : 0,
      pullAngle: blackHolePullAngle,
      warpFlare,
    });
    blackHoleHideFiber = runFork(
      Effect.sleep(`${delayMs} millis`).pipe(
        Effect.andThen(
          Effect.sync(() => {
            blackHoleHideFiber = null;
            if (
              !dragging &&
              !swallowing &&
              blackHoleWindow &&
              !blackHoleWindow.isDestroyed() &&
              blackHoleWindow.isVisible()
            ) {
              blackHoleWindow.hide();
            }
          }),
        ),
      ),
    );
  };

  const ensureBlackHoleWindow = Effect.fn("DesktopLiveVoiceOrb.ensureBlackHoleWindow")(function* (
    bounds: Electron.Rectangle,
  ) {
    if (blackHoleWindow && !blackHoleWindow.isDestroyed()) {
      return blackHoleWindow;
    }
    const win = yield* electronWindow
      .create(
        {
          ...bounds,
          transparent: true,
          backgroundColor: "#00000000",
          frame: false,
          hasShadow: false,
          resizable: false,
          maximizable: false,
          minimizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          focusable: false,
          alwaysOnTop: true,
          show: false,
          title: "Orb Black Hole",
          webPreferences: {
            preload: NodePath.join(__dirname, "preload.cjs"),
            additionalArguments: ["--t3-live-voice-orb"],
            backgroundThrottling: false,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
        { auxiliary: true },
      )
      .pipe(Effect.orDie);

    blackHoleWindow = win;
    blackHoleReady = false;
    lastBlackHoleBounds = bounds;

    configureFloatingWindow(win);
    win.setIgnoreMouseEvents(true);

    win.on("closed", () => {
      if (blackHoleWindow === win) {
        blackHoleWindow = null;
        blackHoleReady = false;
        lastBlackHoleBounds = null;
      }
    });

    win.webContents.once("did-finish-load", () => {
      if (blackHoleWindow !== win || win.isDestroyed()) return;
      blackHoleReady = true;
      pushBlackHoleState(latestBlackHolePayload);
      if (latestBlackHolePayload.visible && !win.isVisible()) {
        win.showInactive();
        if (orbWindow && !orbWindow.isDestroyed()) {
          orbWindow.moveTop();
        }
      }
    });

    const htmlUrl = `data:text/html;charset=utf-8,${encodeURIComponent(createDesktopBlackHoleOverlayHtml())}`;
    void win.loadURL(htmlUrl).catch(() => undefined);
    return win;
  });

  const showBlackHoleAtCursor = (point: { x: number; y: number }, side: "left" | "right") => {
    cancelBlackHoleHide();
    const bounds = computeBlackHoleBoundsForPoint(point, side);
    lastBlackHoleBounds = bounds;
    pushBlackHoleState({
      visible: true,
      proximity: blackHoleProximity,
      captured: blackHoleCaptured,
      swallowProgress: 0,
      pullAngle: blackHolePullAngle,
      warpFlare: false,
    });
    void runPromise(ensureBlackHoleWindow(bounds))
      .then((win) => {
        if (disposed || win.isDestroyed() || !latestBlackHolePayload.visible) return;
        win.setBounds(bounds, false);
        if (blackHoleReady) {
          pushBlackHoleState(latestBlackHolePayload);
          if (!win.isVisible()) {
            win.showInactive();
          }
          if (orbWindow && !orbWindow.isDestroyed()) {
            orbWindow.moveTop();
          }
        }
      })
      .catch(() => undefined);
  };

  const computePanelBounds = (expanded: boolean): Electron.Rectangle => {
    const width = expanded ? DESKTOP_PANEL_EXPANDED_WIDTH : DESKTOP_PANEL_COMPACT_WIDTH;
    const height = expanded ? DESKTOP_PANEL_EXPANDED_HEIGHT : DESKTOP_PANEL_COMPACT_HEIGHT;
    const orbCenterX = Math.round(posX + HALF_WINDOW);
    const orbCenterY = Math.round(posY + HALF_WINDOW);
    const workArea = Electron.screen.getDisplayNearestPoint({
      x: orbCenterX,
      y: orbCenterY,
    }).workArea;

    const margin = 16;
    const orbClearance = 64;
    const preferLeft = orbCenterX > workArea.x + workArea.width / 2;
    const rawX = preferLeft ? orbCenterX + 48 - width : orbCenterX - 48;
    const x = Math.round(
      Math.min(Math.max(workArea.x + margin, rawX), workArea.x + workArea.width - width - margin),
    );

    const spaceAbove = orbCenterY - orbClearance - (workArea.y + margin);
    const spaceBelow = workArea.y + workArea.height - margin - (orbCenterY + orbClearance);
    const placeAbove = spaceAbove >= height || spaceAbove >= spaceBelow;
    const rawY = placeAbove ? orbCenterY - orbClearance - height : orbCenterY + orbClearance;
    const y = Math.round(
      Math.min(Math.max(workArea.y + margin, rawY), workArea.y + workArea.height - height - margin),
    );
    return { x, y, width, height };
  };

  const applyWindowBounds = () => {
    if (!orbWindow || orbWindow.isDestroyed()) return;
    try {
      orbWindow.setBounds(
        {
          x: Math.round(posX),
          y: Math.round(posY),
          width: DESKTOP_ORB_WINDOW_SIZE,
          height: DESKTOP_ORB_WINDOW_SIZE,
        },
        false,
      );
    } catch {
      // Ignore bounds errors during teardown.
    }
  };

  const stopPhysics = () => {
    if (physicsFiber !== null) {
      const running = physicsFiber;
      physicsFiber = null;
      runFork(Fiber.interrupt(running));
    }
    if (velX !== 0 || velY !== 0) {
      velX = 0;
      velY = 0;
      pushRenderState();
    }
  };

  const stepPhysics = () => {
    if (disposed || !orbWindow || orbWindow.isDestroyed() || !latestState.visible) {
      stopPhysics();
      return;
    }
    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0.004, (now - lastTickMs) / 1000));
    lastTickMs = now;

    if (swallowing) {
      const elapsed = Math.max(0, now - swallowStartMs);
      const u = Math.min(1, elapsed / SWALLOW_DURATION_MS);
      const eased = u * u * (2 - u);
      const swirlRadius = (1 - eased) * 14 * Math.sin(u * Math.PI);
      const swirlAngle = u * Math.PI * 3.5;
      posX =
        swallowFromX + (swallowTargetX - swallowFromX) * eased + Math.cos(swirlAngle) * swirlRadius;
      posY =
        swallowFromY + (swallowTargetY - swallowFromY) * eased + Math.sin(swirlAngle) * swirlRadius;
      suckProgress = u;
      blackHoleProximity = 1;
      applyWindowBounds();
      pushRenderState();
      pushBlackHoleState({
        visible: true,
        proximity: 1,
        captured: true,
        swallowProgress: u,
        pullAngle: blackHolePullAngle,
        warpFlare: false,
      });
      if (u >= 1) {
        swallowing = false;
        suckProgress = 0;
        blackHoleProximity = 0;
        blackHoleCaptured = false;
        hasPosition = false;
        if (orbWindow && !orbWindow.isDestroyed() && orbWindow.isVisible()) {
          orbWindow.hide();
        }
        if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) {
          panelWindow.hide();
        }
        scheduleHideBlackHole(680, true);
        stopPhysics();
        void runPromise(forwardActionToMain("removeOrb")).catch(() => undefined);
      }
      return;
    }

    if (dragging) {
      const cursor = Electron.screen.getCursorScreenPoint();
      const bhBounds = computeBlackHoleBoundsForPoint(cursor, blackHoleSide);
      if (
        blackHoleWindow &&
        !blackHoleWindow.isDestroyed() &&
        (!lastBlackHoleBounds ||
          lastBlackHoleBounds.x !== bhBounds.x ||
          lastBlackHoleBounds.y !== bhBounds.y)
      ) {
        lastBlackHoleBounds = bhBounds;
        blackHoleWindow.setBounds(bhBounds, false);
      }
      const bhCenterX = bhBounds.x + DESKTOP_BLACK_HOLE_CENTER_X;
      const bhCenterY = bhBounds.y + DESKTOP_BLACK_HOLE_CENTER_Y;

      let targetX = cursor.x - grabOffsetX;
      let targetY = cursor.y - grabOffsetY;
      const orbCenterTargetX = targetX + HALF_WINDOW;
      const orbCenterTargetY = targetY + HALF_WINDOW;
      const dxBh = orbCenterTargetX - bhCenterX;
      const dyBh = orbCenterTargetY - bhCenterY;
      const dist = Math.hypot(dxBh, dyBh);
      if (dist > 4) {
        blackHolePullAngle = Math.atan2(dyBh, dxBh);
      }

      if (dist >= BLACK_HOLE_CAPTURE_RADIUS + 16) {
        blackHoleArmed = true;
      }
      const armed = blackHoleArmed || (now - dragStartMs > 350 && dist < BLACK_HOLE_CAPTURE_RADIUS);
      blackHoleProximity = armed
        ? Math.max(0, Math.min(1, 1 - (dist - 36) / (BLACK_HOLE_PULL_RADIUS - 36)))
        : 0;
      blackHoleCaptured = armed && dist < BLACK_HOLE_CAPTURE_RADIUS;

      // Subtle gravitational tug toward the wormhole aperture
      if (blackHoleProximity > 0.12) {
        const pullStrength = blackHoleProximity * blackHoleProximity * 0.34;
        targetX += (bhCenterX - HALF_WINDOW - targetX) * pullStrength;
        targetY += (bhCenterY - HALF_WINDOW - targetY) * pullStrength;
      }

      // Light air-resistance spring chase while dragging
      const follow = 1 - Math.exp(-dt * 18);
      const prevX = posX;
      const prevY = posY;
      posX += (targetX - posX) * follow;
      posY += (targetY - posY) * follow;
      const instVx = (posX - prevX) / dt;
      const instVy = (posY - prevY) / dt;
      velX += (instVx - velX) * 0.45;
      velY += (instVy - velY) * 0.45;
      applyWindowBounds();
      emitPositionToMain(false);
      pushRenderState();
      pushBlackHoleState({
        visible: true,
        proximity: blackHoleProximity,
        captured: blackHoleCaptured,
        swallowProgress: 0,
        pullAngle: blackHolePullAngle,
        warpFlare: false,
      });
      return;
    }

    if (activeExpressionTrack) {
      const sample = interpolateDesktopExpression(
        activeExpressionTrack,
        Math.max(0, now - activeExpressionStartMs),
      );
      const prevX = posX;
      const prevY = posY;
      const targetScreenX = activeExpressionOffsetX + sample.x - HALF_WINDOW;
      const targetScreenY = activeExpressionOffsetY + sample.y - HALF_WINDOW;
      const clamped = clampToNearestDisplay(targetScreenX, targetScreenY);
      posX = clamped.x;
      posY = clamped.y;
      velX = (posX - prevX) / dt;
      velY = (posY - prevY) / dt;
      if (sample.done) {
        activeExpressionTrack = null;
        activeExpressionFrame = null;
        velX = 0;
        velY = 0;
        applyWindowBounds();
        emitPositionToMain(true);
        pushRenderState();
        stopPhysics();
        return;
      }
      activeExpressionFrame = sample.frame;
      applyWindowBounds();
      emitPositionToMain(false);
      pushRenderState();
      return;
    }

    if (glideTarget) {
      const follow = 1 - Math.exp(-dt * 8.5);
      const prevX = posX;
      const prevY = posY;
      posX += (glideTarget.x - posX) * follow;
      posY += (glideTarget.y - posY) * follow;
      velX = (posX - prevX) / dt;
      velY = (posY - prevY) / dt;
      const dist = Math.hypot(glideTarget.x - posX, glideTarget.y - posY);
      if (dist < 0.75) {
        posX = glideTarget.x;
        posY = glideTarget.y;
        glideTarget = null;
        applyWindowBounds();
        emitPositionToMain(true);
        stopPhysics();
        return;
      }
      applyWindowBounds();
      emitPositionToMain(false);
      pushRenderState();
      return;
    }

    // Gentle inertial air-resistance coast after drag release
    const speed = Math.hypot(velX, velY);
    if (speed < SETTLE_SPEED) {
      emitPositionToMain(true);
      stopPhysics();
      return;
    }
    const decay = Math.exp(-dt * 9.5);
    velX *= decay;
    velY *= decay;
    const nextX = posX + velX * dt;
    const nextY = posY + velY * dt;
    const clamped = clampToNearestDisplay(nextX, nextY);
    posX = clamped.x;
    posY = clamped.y;
    if (clamped.hitX) velX *= -0.22;
    if (clamped.hitY) velY *= -0.22;
    applyWindowBounds();
    emitPositionToMain(false);
    pushRenderState();
  };

  const ensurePhysicsRunning = () => {
    if (physicsFiber !== null) return;
    lastTickMs = performance.now();
    physicsFiber = runFork(
      Effect.sync(stepPhysics).pipe(Effect.repeat(Schedule.spaced("16 millis"))),
    );
  };

  const forwardActionToMain = Effect.fn("DesktopLiveVoiceOrb.forwardActionToMain")(function* (
    action: DesktopLiveVoiceOrbAction,
  ) {
    const main = yield* electronWindow.main;
    if (Option.isNone(main)) return;
    if (action === "revealMain") {
      yield* electronWindow.reveal(main.value);
    }
    yield* Effect.sync(() => {
      if (!main.value.isDestroyed()) {
        main.value.webContents.send(IpcChannels.LIVE_VOICE_ORB_ACTION_CHANNEL, action);
      }
    });
  });

  const forwardSendTextToMain = Effect.fn("DesktopLiveVoiceOrb.forwardSendTextToMain")(function* (
    text: string,
  ) {
    const main = yield* electronWindow.main;
    if (Option.isNone(main)) return;
    yield* Effect.sync(() => {
      if (!main.value.isDestroyed()) {
        main.value.webContents.send(IpcChannels.LIVE_VOICE_ORB_SEND_TEXT_CHANNEL, text);
      }
    });
  });

  const isLivePhase = () => latestState.phase === "active" || latestState.phase === "connecting";

  const stopDockedIfMainHidden = () => {
    if (disposed || latestState.visible || !isLivePhase()) return;
    void runPromise(forwardActionToMain("stopCall")).catch(() => undefined);
  };

  const stopOnPowerEvent = () => {
    if (disposed || !isLivePhase()) return;
    void runPromise(forwardActionToMain("stopCall")).catch(() => undefined);
  };

  const destroyAuxiliaryWindows = () => {
    stopPhysics();
    activeExpressionTrack = null;
    activeExpressionFrame = null;
    swallowing = false;
    suckProgress = 0;
    blackHoleProximity = 0;
    blackHoleCaptured = false;
    latestTranscript = [];
    latestState = {
      ...latestState,
      visible: false,
      phase: "idle",
      activity: "idle",
      panelOpen: false,
    };
    if (orbWindow && !orbWindow.isDestroyed()) {
      try {
        orbWindow.destroy();
      } catch {
        // Ignore teardown errors.
      }
    }
    orbWindow = null;
    orbReady = false;
    if (panelWindow && !panelWindow.isDestroyed()) {
      try {
        panelWindow.destroy();
      } catch {
        // Ignore teardown errors.
      }
    }
    panelWindow = null;
    panelReady = false;
    cancelBlackHoleHide();
    if (blackHoleWindow && !blackHoleWindow.isDestroyed()) {
      try {
        blackHoleWindow.destroy();
      } catch {
        // Ignore teardown errors.
      }
    }
    blackHoleWindow = null;
    blackHoleReady = false;
  };

  const attachMainWindowVisibilityListeners = (win: Electron.BrowserWindow) => {
    if (watchedMainWindow === win || win.isDestroyed()) return;
    if (watchedMainWindow && !watchedMainWindow.isDestroyed()) {
      watchedMainWindow.removeListener("minimize", stopDockedIfMainHidden);
      watchedMainWindow.removeListener("hide", stopDockedIfMainHidden);
    }
    watchedMainWindow = win;
    win.on("minimize", stopDockedIfMainHidden);
    win.on("hide", stopDockedIfMainHidden);
    win.once("closed", () => {
      if (watchedMainWindow === win) {
        watchedMainWindow = null;
        destroyAuxiliaryWindows();
      }
    });
  };

  let powerListenersAttached = false;
  let focusListenersAttached = false;
  let blurCheckFiber: Fiber.Fiber<unknown, never> | null = null;
  let lastEmittedFocused: boolean | null = null;

  const cancelBlurCheck = () => {
    if (blurCheckFiber !== null) {
      const running = blurCheckFiber;
      blurCheckFiber = null;
      runFork(Fiber.interrupt(running));
    }
  };

  const emitAppFocusState = (focused: boolean) => {
    if (disposed || lastEmittedFocused === focused) return;
    lastEmittedFocused = focused;
    void runPromise(forwardActionToMain(focused ? "appFocus" : "appBlur")).catch(() => undefined);
  };

  const handleAppWindowFocus = () => {
    cancelBlurCheck();
    emitAppFocusState(true);
  };

  const handleAppWindowBlur = () => {
    cancelBlurCheck();
    // Wait briefly so focus handoffs between the main window and Orb's floating panel never flicker.
    blurCheckFiber = runFork(
      Effect.sleep("80 millis").pipe(
        Effect.andThen(
          Effect.sync(() => {
            blurCheckFiber = null;
            if (disposed) return;
            const focused = Electron.BrowserWindow.getFocusedWindow() !== null;
            emitAppFocusState(focused);
          }),
        ),
      ),
    );
  };

  const attachPowerListeners = () => {
    if (disposed) return;
    if (
      !powerListenersAttached &&
      Electron.powerMonitor &&
      typeof Electron.powerMonitor.on === "function"
    ) {
      Electron.powerMonitor.on("lock-screen", stopOnPowerEvent);
      Electron.powerMonitor.on("suspend", stopOnPowerEvent);
      powerListenersAttached = true;
    }
    if (!focusListenersAttached && Electron.app && typeof Electron.app.on === "function") {
      Electron.app.on("browser-window-focus", handleAppWindowFocus);
      Electron.app.on("browser-window-blur", handleAppWindowBlur);
      focusListenersAttached = true;
    }
  };

  const unregisterSummonShortcut = () => {
    if (!registeredAccelerator) return;
    try {
      Electron.globalShortcut.unregister(registeredAccelerator);
    } catch {
      // Ignore teardown errors.
    }
    registeredAccelerator = null;
  };

  const syncSummonShortcut = (nextAccelerator: string | null) => {
    const normalized =
      nextAccelerator && nextAccelerator.trim().length > 0 ? nextAccelerator.trim() : null;
    desiredAccelerator = normalized;
    if (disposed) return;
    attachPowerListeners();
    if (!Electron.app || typeof Electron.app.isReady !== "function" || !Electron.app.isReady()) {
      return;
    }
    if (registeredAccelerator === normalized) return;
    unregisterSummonShortcut();
    if (!normalized) return;
    try {
      const ok = Electron.globalShortcut.register(normalized, () => {
        if (disposed) return;
        void runPromise(forwardActionToMain("toggleCall")).catch(() => undefined);
      });
      registeredAccelerator = ok ? normalized : null;
    } catch {
      registeredAccelerator = null;
    }
  };

  const registerSummonShortcut = () => {
    syncSummonShortcut(desiredAccelerator);
  };

  if (Electron.app && typeof Electron.app.isReady === "function") {
    if (Electron.app.isReady()) {
      registerSummonShortcut();
    } else {
      void Electron.app.whenReady().then(registerSummonShortcut);
    }
  }

  const ensureOrbWindow = Effect.fn("DesktopLiveVoiceOrb.ensureOrbWindow")(function* () {
    if (orbWindow && !orbWindow.isDestroyed()) {
      return orbWindow;
    }
    if (!hasPosition) {
      const initial = defaultWindowPosition();
      posX = initial.x;
      posY = initial.y;
      hasPosition = true;
    }

    const win = yield* electronWindow
      .create(
        {
          x: Math.round(posX),
          y: Math.round(posY),
          width: DESKTOP_ORB_WINDOW_SIZE,
          height: DESKTOP_ORB_WINDOW_SIZE,
          transparent: true,
          backgroundColor: "#00000000",
          frame: false,
          hasShadow: false,
          resizable: false,
          maximizable: false,
          minimizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          focusable: false,
          alwaysOnTop: true,
          show: false,
          title: "Orb",
          webPreferences: {
            preload: NodePath.join(__dirname, "preload.cjs"),
            additionalArguments: ["--t3-live-voice-orb"],
            backgroundThrottling: false,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
        { auxiliary: true },
      )
      .pipe(Effect.orDie);

    orbWindow = win;
    orbReady = false;

    configureFloatingWindow(win);
    win.setIgnoreMouseEvents(true, { forward: true });

    win.on("closed", () => {
      if (orbWindow === win) {
        orbWindow = null;
        orbReady = false;
        stopPhysics();
      }
    });

    win.webContents.once("did-finish-load", () => {
      if (orbWindow !== win || win.isDestroyed()) return;
      orbReady = true;
      pushRenderState();
      if (latestState.visible && !win.isVisible()) {
        win.showInactive();
        emitPositionToMain(true);
      }
    });

    const htmlUrl = `data:text/html;charset=utf-8,${encodeURIComponent(createDesktopOrbOverlayHtml())}`;
    void win.loadURL(htmlUrl).catch(() => undefined);

    return win;
  });

  const ensurePanelWindow = Effect.fn("DesktopLiveVoiceOrb.ensurePanelWindow")(function* (
    expanded: boolean,
  ) {
    if (panelWindow && !panelWindow.isDestroyed()) {
      return panelWindow;
    }
    if (!hasPosition) {
      const initial = defaultWindowPosition();
      posX = initial.x;
      posY = initial.y;
      hasPosition = true;
    }
    const bounds = computePanelBounds(expanded);
    const win = yield* electronWindow
      .create(
        {
          ...bounds,
          transparent: true,
          backgroundColor: "#00000000",
          frame: false,
          hasShadow: true,
          resizable: false,
          maximizable: false,
          minimizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          focusable: true,
          alwaysOnTop: true,
          show: false,
          title: "Orb Panel",
          webPreferences: {
            preload: NodePath.join(__dirname, "preload.cjs"),
            additionalArguments: ["--t3-live-voice-orb"],
            backgroundThrottling: false,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
        { auxiliary: true },
      )
      .pipe(Effect.orDie);

    panelWindow = win;
    panelReady = false;
    lastPanelExpanded = expanded;

    configureFloatingWindow(win);

    win.on("closed", () => {
      if (panelWindow === win) {
        panelWindow = null;
        panelReady = false;
      }
    });

    win.webContents.once("did-finish-load", () => {
      if (panelWindow !== win || win.isDestroyed()) return;
      panelReady = true;
      pushRenderState({ includeTranscript: true, targets: "panel" });
      if (latestState.visible && latestState.panelOpen && !win.isVisible()) {
        win.setBounds(computePanelBounds(Boolean(latestState.panelExpanded)), false);
        win.show();
      }
    });

    const htmlUrl = `data:text/html;charset=utf-8,${encodeURIComponent(createDesktopPanelOverlayHtml())}`;
    void win.loadURL(htmlUrl).catch(() => undefined);

    return win;
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      disposed = true;
      stopPhysics();
      if (watchedMainWindow && !watchedMainWindow.isDestroyed()) {
        watchedMainWindow.removeListener("minimize", stopDockedIfMainHidden);
        watchedMainWindow.removeListener("hide", stopDockedIfMainHidden);
      }
      watchedMainWindow = null;
      cancelBlurCheck();
      if (
        focusListenersAttached &&
        Electron.app &&
        typeof Electron.app.removeListener === "function"
      ) {
        Electron.app.removeListener("browser-window-focus", handleAppWindowFocus);
        Electron.app.removeListener("browser-window-blur", handleAppWindowBlur);
        focusListenersAttached = false;
      }
      if (
        powerListenersAttached &&
        Electron.powerMonitor &&
        typeof Electron.powerMonitor.removeListener === "function"
      ) {
        Electron.powerMonitor.removeListener("lock-screen", stopOnPowerEvent);
        Electron.powerMonitor.removeListener("suspend", stopOnPowerEvent);
        powerListenersAttached = false;
      }
      unregisterSummonShortcut();
      destroyAuxiliaryWindows();
    }),
  );

  return DesktopLiveVoiceOrb.of({
    syncState: Effect.fn("DesktopLiveVoiceOrb.syncState")(function* (state) {
      const { transcript, ...stateWithoutTranscript } = state;
      const transcriptUpdated = transcript !== undefined;
      if (transcriptUpdated) {
        latestTranscript = transcript;
      }
      latestState = stateWithoutTranscript;
      if (state.toggleAccelerator !== undefined) {
        syncSummonShortcut(state.toggleAccelerator);
      }
      const main = yield* electronWindow.main;
      if (Option.isSome(main) && !main.value.isDestroyed()) {
        attachMainWindowVisibilityListeners(main.value);
      }
      if (!state.visible) {
        activeExpressionTrack = null;
        activeExpressionFrame = null;
        stopPhysics();
        swallowing = false;
        suckProgress = 0;
        blackHoleProximity = 0;
        blackHoleCaptured = false;
        if (orbWindow && !orbWindow.isDestroyed() && orbWindow.isVisible()) {
          orbWindow.hide();
        }
        if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) {
          panelWindow.hide();
        }
        if (!latestBlackHolePayload.warpFlare) {
          scheduleHideBlackHole(320, false);
        }
        if (
          isLivePhase() &&
          Option.isSome(main) &&
          !main.value.isDestroyed() &&
          (!main.value.isVisible() || main.value.isMinimized())
        ) {
          yield* forwardActionToMain("stopCall");
        }
        return;
      }

      const win = yield* ensureOrbWindow();
      if (orbReady) {
        pushRenderState({ targets: "orb" });
        if (!win.isDestroyed() && !win.isVisible()) {
          win.showInactive();
          emitPositionToMain(true);
        }
      }

      if (state.panelOpen) {
        const expanded = Boolean(state.panelExpanded);
        const panel = yield* ensurePanelWindow(expanded);
        if (panelReady && !panel.isDestroyed()) {
          const wasHidden = !panel.isVisible();
          if (wasHidden || expanded !== lastPanelExpanded) {
            lastPanelExpanded = expanded;
            panel.setBounds(computePanelBounds(expanded), false);
          }
          pushRenderState({
            includeTranscript: transcriptUpdated || wasHidden,
            targets: "panel",
          });
          if (wasHidden) {
            panel.show();
          }
        }
      } else if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) {
        panelWindow.hide();
      }
    }),

    moveTo: Effect.fn("DesktopLiveVoiceOrb.moveTo")(function* (input) {
      let targetScreenX = input.x;
      let targetScreenY = input.y;
      if (input.space === "viewport") {
        const main = yield* electronWindow.main;
        if (Option.isSome(main) && !main.value.isDestroyed()) {
          const bounds = main.value.getContentBounds();
          targetScreenX = bounds.x + input.x;
          targetScreenY = bounds.y + input.y;
        }
      }
      yield* Effect.sync(() => {
        activeExpressionTrack = null;
        if (activeExpressionFrame !== null) {
          activeExpressionFrame = null;
          pushRenderState();
        }
        const clamped = clampToNearestDisplay(
          targetScreenX - HALF_WINDOW,
          targetScreenY - HALF_WINDOW,
        );
        if (!hasPosition) {
          posX = clamped.x;
          posY = clamped.y;
          hasPosition = true;
          applyWindowBounds();
          emitPositionToMain(true);
          return;
        }
        if (input.animated === false) {
          glideTarget = null;
          posX = clamped.x;
          posY = clamped.y;
          applyWindowBounds();
          emitPositionToMain(true);
          stopPhysics();
          return;
        }
        if (!dragging) {
          glideTarget = { x: clamped.x, y: clamped.y };
          ensurePhysicsRunning();
        }
      });
    }),

    express: Effect.fn("DesktopLiveVoiceOrb.express")(function* (track) {
      let offsetX = 0;
      let offsetY = 0;
      if (track.space === "viewport") {
        const main = yield* electronWindow.main;
        if (Option.isSome(main) && !main.value.isDestroyed()) {
          const bounds = main.value.getContentBounds();
          offsetX = bounds.x;
          offsetY = bounds.y;
        }
      }
      yield* Effect.sync(() => {
        if (dragging || swallowing || track.frames.length < 2) return;
        glideTarget = null;
        activeExpressionTrack = track;
        activeExpressionStartMs = performance.now();
        activeExpressionOffsetX = offsetX;
        activeExpressionOffsetY = offsetY;
        const first = track.frames[0]!;
        if (!hasPosition) {
          const clamped = clampToNearestDisplay(
            offsetX + first.x - HALF_WINDOW,
            offsetY + first.y - HALF_WINDOW,
          );
          posX = clamped.x;
          posY = clamped.y;
          hasPosition = true;
        }
        activeExpressionFrame = { ...first.expr };
        ensurePhysicsRunning();
      });
    }),

    isOrbSender: (senderId) =>
      (orbWindow !== null && !orbWindow.isDestroyed() && orbWindow.webContents.id === senderId) ||
      (panelWindow !== null &&
        !panelWindow.isDestroyed() &&
        panelWindow.webContents.id === senderId),

    handleOrbAction: Effect.fn("DesktopLiveVoiceOrb.handleOrbAction")(function* (action) {
      yield* forwardActionToMain(action);
    }),

    handleOrbSendText: Effect.fn("DesktopLiveVoiceOrb.handleOrbSendText")(function* (text) {
      yield* forwardSendTextToMain(text);
    }),

    handleOrbDrag: (input) => {
      if (!orbWindow || orbWindow.isDestroyed()) return;
      if (input.phase === "start") {
        const cursor = Electron.screen.getCursorScreenPoint();
        if (!hasPosition) {
          const bounds = orbWindow.getBounds();
          posX = bounds.x;
          posY = bounds.y;
          hasPosition = true;
        }
        grabOffsetX = cursor.x - posX;
        grabOffsetY = cursor.y - posY;
        dragging = true;
        swallowing = false;
        suckProgress = 0;
        dragStartMs = performance.now();
        const orbCenter = { x: posX + HALF_WINDOW, y: posY + HALF_WINDOW };
        blackHoleSide = pickOppositeBlackHoleSide(orbCenter);
        const bhBounds = computeBlackHoleBoundsForPoint(cursor, blackHoleSide);
        const bhCenterX = bhBounds.x + DESKTOP_BLACK_HOLE_CENTER_X;
        const bhCenterY = bhBounds.y + DESKTOP_BLACK_HOLE_CENTER_Y;
        const startDist = Math.hypot(orbCenter.x - bhCenterX, orbCenter.y - bhCenterY);
        if (startDist > 4) {
          blackHolePullAngle = Math.atan2(orbCenter.y - bhCenterY, orbCenter.x - bhCenterX);
        }
        blackHoleArmed = startDist >= BLACK_HOLE_CAPTURE_RADIUS + 16;
        blackHoleProximity = 0;
        blackHoleCaptured = false;
        glideTarget = null;
        activeExpressionTrack = null;
        activeExpressionFrame = null;
        velX = 0;
        velY = 0;
        orbWindow.setIgnoreMouseEvents(false);
        showBlackHoleAtCursor(cursor, blackHoleSide);
        ensurePhysicsRunning();
        return;
      }
      if (input.phase === "move") {
        if (!dragging) {
          const cursor = Electron.screen.getCursorScreenPoint();
          grabOffsetX = cursor.x - posX;
          grabOffsetY = cursor.y - posY;
          dragging = true;
          dragStartMs = performance.now();
          blackHoleSide = pickOppositeBlackHoleSide({
            x: posX + HALF_WINDOW,
            y: posY + HALF_WINDOW,
          });
          showBlackHoleAtCursor(cursor, blackHoleSide);
        }
        glideTarget = null;
        ensurePhysicsRunning();
        return;
      }
      // phase === "end": swallow into the bottom-right black hole if captured, else coast smoothly
      dragging = false;
      if (blackHoleCaptured && lastBlackHoleBounds) {
        swallowing = true;
        swallowStartMs = performance.now();
        swallowFromX = posX;
        swallowFromY = posY;
        swallowTargetX = lastBlackHoleBounds.x + DESKTOP_BLACK_HOLE_CENTER_X - HALF_WINDOW;
        swallowTargetY = lastBlackHoleBounds.y + DESKTOP_BLACK_HOLE_CENTER_Y - HALF_WINDOW;
        velX = 0;
        velY = 0;
        ensurePhysicsRunning();
        return;
      }

      blackHoleProximity = 0;
      blackHoleCaptured = false;
      scheduleHideBlackHole(440, false);
      pushRenderState();
      emitPositionToMain(true);

      const speed = Math.hypot(velX, velY);
      if (speed > MAX_COAST_SPEED) {
        const scale = MAX_COAST_SPEED / speed;
        velX *= scale;
        velY *= scale;
      }
      if (Math.hypot(velX, velY) >= SETTLE_SPEED) {
        ensurePhysicsRunning();
      } else {
        stopPhysics();
      }
    },

    handleOrbInteractive: (interactive) => {
      if (!orbWindow || orbWindow.isDestroyed()) return;
      if (dragging) {
        orbWindow.setIgnoreMouseEvents(false);
        return;
      }
      if (interactive) {
        orbWindow.setIgnoreMouseEvents(false);
      } else {
        orbWindow.setIgnoreMouseEvents(true, { forward: true });
      }
    },
  });
});

export const layer = Layer.effect(DesktopLiveVoiceOrb, make);
