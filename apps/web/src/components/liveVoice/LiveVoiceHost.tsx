import { useAtomValue } from "@effect/atom-react";
import { useLocation, useRouter } from "@tanstack/react-router";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { DesktopLiveVoiceOrbAction, DesktopLiveVoiceOrbState } from "@t3tools/contracts/ipc";
import type { KeybindingShortcut } from "@t3tools/contracts/keybindings";
import {
  DEFAULT_REALTIME_VOICE_MODEL,
  DEFAULT_REALTIME_VOICE_NAME,
  DEFAULT_REALTIME_VOICE_PROVIDER,
  DEFAULT_REALTIME_VOICE_SPEECH_EAGERNESS,
  DEFAULT_REALTIME_VOICE_SPEECH_RATE,
  DEFAULT_REALTIME_VOICE_THINKING_LEVEL,
  MINI_ORB_THREAD_ID,
  clampRealtimeVoiceSpeechRate,
  normalizeRealtimeVoiceModel,
  normalizeRealtimeVoiceName,
} from "@t3tools/contracts/realtimeVoice";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Option from "effect/Option";
import { AudioLinesIcon, KeyRoundIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { T, useGT } from "gt-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { findEffectiveShortcutForCommand } from "../../keybindings";
import { liveVoiceController, type MiniOrbThreadBridge } from "../../liveVoice/realtimeClient";
import {
  buildMiniOrbMessageText,
  deriveMiniOrbRunSnapshot,
  resolveMiniOrbModelSelection,
  summarizeMiniOrbForReadTool,
} from "../../liveVoice/miniOrbThread";
import { sampleOrbExpressionTrack } from "../../liveVoice/orbExpressionEngine";
import {
  clampOrbPosition,
  liveVoiceAudioTelemetry,
  useLiveVoiceStore,
} from "../../liveVoice/liveVoiceStore";
import type { LiveVoiceRouteContext } from "../../liveVoice/uiController";
import { registerCommands } from "../../shortcuts/dispatcher";
import { readProject, readThreadShell } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  orchestrationDispatchCommand,
  orchestrationLaunchThread,
  projectsEnsureScratchCommand,
  threadProjectionRead,
} from "../../state/orchestration";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { usePreparedConnection } from "../../state/session";
import {
  isThreadStatusRunning,
  liveThreadStatusSnapshotAtom,
  useEnvironmentThread,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveThreadRouteTarget } from "../../threadRoutes";
import { Button } from "../ui/button";
import { EtherealOrbCanvas } from "./EtherealOrbCanvas";
import { LiveVoiceBlackHole, getWebBlackHoleCenter } from "./LiveVoiceBlackHole";
import { LiveVoiceCallPanel } from "./LiveVoiceCallPanel";
import { LiveVoiceCanvasOverlay } from "./LiveVoiceCanvasOverlay";
import { LiveVoicePillLabel } from "./LiveVoicePillLabel";
import { LiveVoiceSpotlight } from "./LiveVoiceSpotlight";
import { LiveVoiceVisualCard } from "./LiveVoiceVisualCard";

type LiveVoiceAction =
  | { readonly _tag: "ToggleCall" }
  | { readonly _tag: "StartCall" }
  | { readonly _tag: "EndCall" }
  | { readonly _tag: "OpenPhoneView" }
  | { readonly _tag: "SendText"; readonly text: string };

const actionListeners = new Set<(action: LiveVoiceAction) => void>();

export function dispatchLiveVoiceAction(action: LiveVoiceAction): void {
  for (const listener of actionListeners) {
    listener(action);
  }
}

const MAX_DRAG_COAST_SPEED = 1400;
const DRAG_SETTLE_SPEED = 5;
const BLACK_HOLE_CAPTURE_RADIUS = 88;
const BLACK_HOLE_PULL_RADIUS = 176;
const SWALLOW_DURATION_MS = 340;

function keybindingShortcutToElectronAccelerator(
  shortcut: KeybindingShortcut | null,
): string | null {
  if (!shortcut) return null;
  const keyRaw = shortcut.key.trim();
  if (!keyRaw) return null;
  const parts: Array<string> = [];
  if (shortcut.modKey) parts.push("CommandOrControl");
  if (shortcut.metaKey && !shortcut.modKey) parts.push("Super");
  if (shortcut.ctrlKey && !shortcut.modKey) parts.push("Control");
  if (shortcut.altKey) parts.push("Alt");
  if (shortcut.shiftKey) parts.push("Shift");
  if (parts.length === 0) return null;
  const keyMap: Record<string, string> = {
    " ": "Space",
    space: "Space",
    escape: "Escape",
    enter: "Return",
    tab: "Tab",
    backspace: "Backspace",
    delete: "Delete",
    arrowup: "Up",
    arrowdown: "Down",
    arrowleft: "Left",
    arrowright: "Right",
  };
  const lowered = keyRaw.toLowerCase();
  const normalizedKey = keyMap[lowered] ?? (keyRaw.length === 1 ? keyRaw.toUpperCase() : keyRaw);
  parts.push(normalizedKey);
  return parts.join("+");
}

export function LiveVoiceHost({ hidden = false }: { readonly hidden?: boolean }) {
  const gt = useGT();
  const router = useRouter();
  const pathname = useLocation({ select: (location) => location.pathname });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const readThreadProjection = useAtomCommand(threadProjectionRead, {
    reportFailure: false,
  });
  const runLaunchThread = useAtomCommand(orchestrationLaunchThread, {
    reportFailure: false,
  });
  const runDispatchCommand = useAtomCommand(orchestrationDispatchCommand, {
    reportFailure: false,
  });
  const runEnsureScratch = useAtomCommand(projectsEnsureScratchCommand, {
    reportFailure: false,
  });
  const liveVoiceToggleShortcut = findEffectiveShortcutForCommand(keybindings, "liveVoice.toggle");
  const liveVoiceToggleAccelerator =
    keybindingShortcutToElectronAccelerator(liveVoiceToggleShortcut);
  const orbVisible = useClientSettings((settings) => settings.liveVoiceOrbVisible);
  const desktopFloatSetting = useClientSettings((settings) => settings.liveVoiceDesktopFloat);
  const configuredProvider = useClientSettings(
    (settings) => settings.liveVoiceProvider ?? DEFAULT_REALTIME_VOICE_PROVIDER,
  );
  const configuredModel = useClientSettings(
    (settings) => settings.liveVoiceModel ?? DEFAULT_REALTIME_VOICE_MODEL,
  );
  const configuredVoice = useClientSettings(
    (settings) => settings.liveVoiceVoice ?? DEFAULT_REALTIME_VOICE_NAME,
  );
  const configuredSpeechRate = useClientSettings(
    (settings) => settings.liveVoiceSpeechRate ?? DEFAULT_REALTIME_VOICE_SPEECH_RATE,
  );
  const configuredSpeechEagerness = useClientSettings(
    (settings) => settings.liveVoiceSpeechEagerness ?? DEFAULT_REALTIME_VOICE_SPEECH_EAGERNESS,
  );
  const configuredThinkingLevel = useClientSettings(
    (settings) => settings.liveVoiceThinkingLevel ?? DEFAULT_REALTIME_VOICE_THINKING_LEVEL,
  );
  const miniOrbEnabled = useClientSettings((settings) => settings.liveVoiceMiniOrbEnabled ?? true);
  const effectiveProvider = configuredProvider;
  const configuredSubagentModelSelection = useClientSettings(
    (settings) => settings.liveVoiceSubagentModelSelection ?? null,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const routeTarget = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const draftId = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const activeDraftSession = useComposerDraftStore((state) =>
    draftId ? state.getDraftSession(draftId) : null,
  );
  const activeEnvironmentId: EnvironmentId | null =
    routeTarget?.kind === "server"
      ? routeTarget.threadRef.environmentId
      : activeDraftSession
        ? activeDraftSession.environmentId
        : (primaryEnvironmentId ?? null);
  const activeThreadId: ThreadId | null =
    routeTarget?.kind === "server" ? routeTarget.threadRef.threadId : null;
  const activeDraftProjectId: ProjectId | null = activeDraftSession?.projectId ?? null;
  const preparedOption = usePreparedConnection(activeEnvironmentId);
  const prepared = Option.getOrNull(preparedOption);
  const activeServerConfig = useAtomValue(serverEnvironment.configValueAtom(activeEnvironmentId));

  const [miniOrbWatchedEnvId, setMiniOrbWatchedEnvId] = useState<EnvironmentId | null>(null);
  const miniOrbLabelRef = useRef("Mini-Orb");
  const miniOrbActiveRunIdRef = useRef<RunId | null>(null);
  const miniOrbNotifiedRunIdRef = useRef<string | null>(null);
  const miniOrbDispatchedInSessionRef = useRef(false);
  const miniOrbThreadState = useEnvironmentThread(
    miniOrbWatchedEnvId,
    miniOrbWatchedEnvId !== null ? MINI_ORB_THREAD_ID : null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors live hidden Mini-Orb thread runs into the orbiting pill and notifies Orb on completion
  useEffect(() => {
    if (miniOrbWatchedEnvId === null || Option.isNone(miniOrbThreadState.data)) return;
    const projection = miniOrbThreadState.data.value;
    const derived = deriveMiniOrbRunSnapshot(
      projection,
      miniOrbLabelRef.current,
      activeServerConfig?.providers ?? [],
    );
    if (derived.activeRun && derived.snapshot) {
      miniOrbActiveRunIdRef.current = derived.activeRun.id;
      useLiveVoiceStore.getState().setActiveOrbSubagents([derived.snapshot]);
      return;
    }
    miniOrbActiveRunIdRef.current = null;
    useLiveVoiceStore.getState().setActiveOrbSubagents([]);
    if (
      miniOrbDispatchedInSessionRef.current &&
      derived.latestRun &&
      derived.snapshot &&
      miniOrbNotifiedRunIdRef.current !== derived.latestRun.id
    ) {
      miniOrbNotifiedRunIdRef.current = derived.latestRun.id;
      miniOrbDispatchedInSessionRef.current = false;
      liveVoiceController.notifyMiniOrbRunFinished(derived.snapshot);
    }
  }, [miniOrbWatchedEnvId, miniOrbThreadState.data, activeServerConfig?.providers]);

  const phase = useLiveVoiceStore((state) => state.phase);
  const errorMessage = useLiveVoiceStore((state) => state.errorMessage);
  const errorNeedsOpenAiKey = useLiveVoiceStore((state) => state.errorNeedsOpenAiKey);
  const startedAt = useLiveVoiceStore((state) => state.startedAt);
  const model = useLiveVoiceStore((state) => state.model);
  const muted = useLiveVoiceStore((state) => state.muted);
  const backgroundPaused = useLiveVoiceStore((state) => state.backgroundPaused);
  const speakerMuted = useLiveVoiceStore((state) => state.speakerMuted);
  const videoMode = useLiveVoiceStore((state) => state.videoMode);
  const supportsVideo = useLiveVoiceStore((state) => state.supportsVideo);
  const watchedThreads = useLiveVoiceStore((state) => state.watchedThreads);
  const activeOrbSubagents = useLiveVoiceStore((state) => state.activeOrbSubagents);
  const threadStatusSnapshot = useAtomValue(liveThreadStatusSnapshotAtom);
  let extraRunningWatchedCount = 0;
  for (const watched of watchedThreads) {
    const shell = threadStatusSnapshot.statusByScopedThreadKey.get(
      `${watched.environmentId}:${watched.threadId}`,
    );
    if (shell && !shell.isSubagent && isThreadStatusRunning(shell.status)) {
      extraRunningWatchedCount += 1;
    }
  }
  const orbitingSubagentCount =
    threadStatusSnapshot.activeSubagentCount + extraRunningWatchedCount + activeOrbSubagents.length;
  const latestOrbSubagent = activeOrbSubagents.at(-1) ?? null;
  const subagentStatusText =
    activeOrbSubagents.length === 1 && latestOrbSubagent
      ? latestOrbSubagent.statusText
      : activeOrbSubagents.length > 1 && latestOrbSubagent
        ? `${activeOrbSubagents.length} mini-orbs · ${latestOrbSubagent.statusText}`
        : null;
  const orbitingSubagentCountRef = useRef(orbitingSubagentCount);
  const subagentStatusTextRef = useRef(subagentStatusText);
  const notifyingThreadIdsRef = useRef(new Set<string>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors latest subagent count and status into refs for the 20Hz desktop telemetry interval
  useEffect(() => {
    orbitingSubagentCountRef.current = orbitingSubagentCount;
    subagentStatusTextRef.current = subagentStatusText;
  }, [orbitingSubagentCount, subagentStatusText]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- propagates Orb subagent model preference changes into the live realtime controller
  useEffect(() => {
    liveVoiceController.setSubagentModelSelection(configuredSubagentModelSelection);
  }, [configuredSubagentModelSelection]);
  const mood = useLiveVoiceStore((state) => state.mood);
  const activeDance = useLiveVoiceStore((state) => state.activeDance);
  const activeExpression = useLiveVoiceStore((state) => state.activeExpression);
  const activity = useLiveVoiceStore((state) => state.activity);
  const userSpeaking = useLiveVoiceStore((state) => state.userSpeaking);
  const userSpeechConfirmed = useLiveVoiceStore((state) => state.userSpeechConfirmed);
  const statusHint = useLiveVoiceStore((state) => state.statusHint);
  const transcript = useLiveVoiceStore((state) => state.transcript);
  const orbPosition = useLiveVoiceStore((state) => state.orbPosition);
  const panelMode = useLiveVoiceStore((state) => state.panelMode);

  const [dragMotionActive, setDragMotionActive] = useState(false);
  const [thinkingLongEnough, setThinkingLongEnough] = useState(false);
  const isThinkingActive = phase === "active" && !backgroundPaused && activity === "thinking";
  const showThinkingLabel = isThinkingActive && thinkingLongEnough;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- delays the Thinking pill label by 5s so brief turns rely solely on Orb's thinking animation
  useEffect(() => {
    if (!isThinkingActive) return;
    const timer = window.setTimeout(() => {
      setThinkingLongEnough(true);
    }, 5000);
    return () => {
      window.clearTimeout(timer);
      setThinkingLongEnough(false);
    };
  }, [isThinkingActive]);
  const [blackHoleUi, setBlackHoleUi] = useState<{
    visible: boolean;
    side: "left" | "right";
    proximity: number;
    captured: boolean;
    swallowProgress: number;
    pullAngle: number;
    warpFlareId: number;
  }>({
    visible: false,
    side: "left",
    proximity: 0,
    captured: false,
    swallowProgress: 0,
    pullAngle: -Math.PI * 0.75,
    warpFlareId: 0,
  });

  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    targetX: number;
    targetY: number;
    startedAtMs: number;
    blackHoleSide: "left" | "right";
    blackHoleArmed: boolean;
    captured: boolean;
    moved: boolean;
  } | null>(null);

  const dragPhysicsRef = useRef<{
    rafId: number | null;
    lastMs: number;
    x: number;
    y: number;
    vx: number;
    vy: number;
    swallowing: boolean;
    swallowStartMs: number;
    swallowFromX: number;
    swallowFromY: number;
    swallowTargetX: number;
    swallowTargetY: number;
  }>({
    rafId: null,
    lastMs: 0,
    x: orbPosition.x,
    y: orbPosition.y,
    vx: 0,
    vy: 0,
    swallowing: false,
    swallowStartMs: 0,
    swallowFromX: 0,
    swallowFromY: 0,
    swallowTargetX: 0,
    swallowTargetY: 0,
  });

  const lastToggleAtRef = useRef(0);
  const pendingOrbClickTimerRef = useRef<number | null>(null);
  const lastLiveOrbToggleAtRef = useRef(0);
  const desktopOrbBridge =
    typeof window !== "undefined" ? window.desktopBridge?.liveVoiceOrb : undefined;
  const isLive = phase === "active" || phase === "connecting";
  const shouldRenderOrb = !hidden && (orbVisible || isLive || phase === "error");
  const desktopFloating = Boolean(desktopOrbBridge) && desktopFloatSetting && !hidden;
  const desktopFloatingRef = useRef(desktopFloating);
  const appFocusedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- undocked desktop orb stays always-on-top so it never pauses on background blur, while docked orb pauses when unfocused
  useEffect(() => {
    desktopFloatingRef.current = desktopFloating;
    if (!desktopOrbBridge) return;
    if (desktopFloating) {
      liveVoiceController.setBackgroundPaused(false);
    } else if (!appFocusedRef.current) {
      liveVoiceController.setBackgroundPaused(true);
    }
  }, [desktopFloating, desktopOrbBridge]);

  const stopDragPhysics = useStableCallback((triggerWarpFlare = false) => {
    const physics = dragPhysicsRef.current;
    if (physics.rafId !== null) {
      window.cancelAnimationFrame(physics.rafId);
      physics.rafId = null;
    }
    physics.vx = 0;
    physics.vy = 0;
    physics.swallowing = false;
    liveVoiceAudioTelemetry.dragVx = 0;
    liveVoiceAudioTelemetry.dragVy = 0;
    setDragMotionActive(false);
    setBlackHoleUi((prev) => ({
      ...prev,
      visible: false,
      proximity: 0,
      captured: false,
      swallowProgress: 0,
      warpFlareId: triggerWarpFlare ? prev.warpFlareId + 1 : prev.warpFlareId,
    }));
  });

  const startDragPhysics = useStableCallback(() => {
    const physics = dragPhysicsRef.current;
    if (physics.rafId !== null) return;
    physics.lastMs = performance.now();
    setDragMotionActive(true);

    const step = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.004, (now - physics.lastMs) / 1000));
      physics.lastMs = now;

      if (physics.swallowing) {
        const u = Math.min(1, Math.max(0, (now - physics.swallowStartMs) / SWALLOW_DURATION_MS));
        const eased = u * u * (2 - u);
        const swirlR = (1 - eased) * 14 * Math.sin(u * Math.PI);
        const swirlA = u * Math.PI * 3.5;
        physics.x =
          physics.swallowFromX +
          (physics.swallowTargetX - physics.swallowFromX) * eased +
          Math.cos(swirlA) * swirlR;
        physics.y =
          physics.swallowFromY +
          (physics.swallowTargetY - physics.swallowFromY) * eased +
          Math.sin(swirlA) * swirlR;
        useLiveVoiceStore.getState().setOrbPosition(physics.x, physics.y, false);
        setBlackHoleUi((prev) => ({
          ...prev,
          visible: true,
          proximity: 1,
          captured: true,
          swallowProgress: u,
        }));
        if (u >= 1) {
          stopDragPhysics(true);
          useLiveVoiceStore.getState().parkOrb();
          liveVoiceController.stop();
          void updateClientSettings({ liveVoiceOrbVisible: false });
          return;
        }
        physics.rafId = window.requestAnimationFrame(step);
        return;
      }

      const drag = dragStateRef.current;
      if (drag && drag.moved) {
        const bhCenter = getWebBlackHoleCenter(drag.blackHoleSide);
        let targetX = drag.targetX;
        let targetY = drag.targetY;
        const dxBh = targetX - bhCenter.x;
        const dyBh = targetY - bhCenter.y;
        const dist = Math.hypot(dxBh, dyBh);
        const pullAngle = dist > 4 ? Math.atan2(dyBh, dxBh) : -Math.PI * 0.75;
        if (dist >= BLACK_HOLE_CAPTURE_RADIUS + 16) {
          drag.blackHoleArmed = true;
        }
        const armed =
          drag.blackHoleArmed || (now - drag.startedAtMs > 350 && dist < BLACK_HOLE_CAPTURE_RADIUS);
        const proximity = armed
          ? Math.max(0, Math.min(1, 1 - (dist - 36) / (BLACK_HOLE_PULL_RADIUS - 36)))
          : 0;
        const captured = armed && dist < BLACK_HOLE_CAPTURE_RADIUS;
        drag.captured = captured;

        if (proximity > 0.12) {
          const pullStrength = proximity * proximity * 0.34;
          targetX += (bhCenter.x - targetX) * pullStrength;
          targetY += (bhCenter.y - targetY) * pullStrength;
        }

        // Light air-resistance spring chase while pointer holds the orb
        const follow = 1 - Math.exp(-dt * 18);
        const prevX = physics.x;
        const prevY = physics.y;
        physics.x += (targetX - physics.x) * follow;
        physics.y += (targetY - physics.y) * follow;
        const clamped = clampOrbPosition(physics.x, physics.y);
        physics.x = clamped.x;
        physics.y = clamped.y;

        const instVx = (physics.x - prevX) / dt;
        const instVy = (physics.y - prevY) / dt;
        physics.vx += (instVx - physics.vx) * 0.45;
        physics.vy += (instVy - physics.vy) * 0.45;
        liveVoiceAudioTelemetry.dragVx = physics.vx;
        liveVoiceAudioTelemetry.dragVy = physics.vy;
        useLiveVoiceStore.getState().setOrbPosition(physics.x, physics.y, false);
        setBlackHoleUi((prev) => ({
          ...prev,
          visible: true,
          side: drag.blackHoleSide,
          proximity,
          captured,
          swallowProgress: 0,
          pullAngle,
        }));
        physics.rafId = window.requestAnimationFrame(step);
        return;
      }

      // Gentle inertial air-resistance coast to rest on release
      const speed = Math.hypot(physics.vx, physics.vy);
      if (speed < DRAG_SETTLE_SPEED) {
        stopDragPhysics();
        return;
      }
      const decay = Math.exp(-dt * 9.5);
      physics.vx *= decay;
      physics.vy *= decay;
      const nextX = physics.x + physics.vx * dt;
      const nextY = physics.y + physics.vy * dt;
      const clamped = clampOrbPosition(nextX, nextY);
      if (clamped.x !== nextX) physics.vx *= -0.22;
      if (clamped.y !== nextY) physics.vy *= -0.22;
      physics.x = clamped.x;
      physics.y = clamped.y;
      liveVoiceAudioTelemetry.dragVx = physics.vx;
      liveVoiceAudioTelemetry.dragVy = physics.vy;
      useLiveVoiceStore.getState().setOrbPosition(physics.x, physics.y, false);
      physics.rafId = window.requestAnimationFrame(step);
    };

    physics.rafId = window.requestAnimationFrame(step);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels active drag physics RAF on unmount or when switching to the desktop floating orb
  useEffect(() => {
    if (desktopFloating) {
      stopDragPhysics();
    }
    return () => {
      stopDragPhysics();
    };
  }, [desktopFloating, stopDragPhysics]);

  const getRouteContext = useStableCallback((): LiveVoiceRouteContext => {
    let projectId: ProjectId | null = activeDraftProjectId;
    let projectTitle: string | null = null;
    let threadTitle: string | null = null;
    if (activeEnvironmentId && activeThreadId) {
      const shell = readThreadShell(scopeThreadRef(activeEnvironmentId, activeThreadId));
      if (shell) {
        threadTitle = shell.title;
        projectId = shell.projectId;
        const project = readProject(scopeProjectRef(activeEnvironmentId, shell.projectId));
        projectTitle = project?.title ?? null;
      }
    } else if (activeEnvironmentId && activeDraftProjectId) {
      const project = readProject(scopeProjectRef(activeEnvironmentId, activeDraftProjectId));
      projectTitle = project?.title ?? null;
    }
    return {
      pathname,
      environmentId: activeEnvironmentId,
      projectId,
      projectTitle,
      threadId: activeThreadId,
      threadTitle,
    };
  });

  const getActiveWorkspaceCwd = useStableCallback((): string | null => {
    if (!activeEnvironmentId) return null;
    if (activeThreadId) {
      const shell = readThreadShell(scopeThreadRef(activeEnvironmentId, activeThreadId));
      if (!shell) return null;
      if (shell.worktreePath) return shell.worktreePath;
      const project = readProject(scopeProjectRef(activeEnvironmentId, shell.projectId));
      return project?.workspaceRoot ?? null;
    }
    if (activeDraftSession?.worktreePath) {
      return activeDraftSession.worktreePath;
    }
    if (activeDraftProjectId) {
      const project = readProject(scopeProjectRef(activeEnvironmentId, activeDraftProjectId));
      return project?.workspaceRoot ?? null;
    }
    return null;
  });

  const sendToMiniOrb = useStableCallback(
    async (input: Parameters<MiniOrbThreadBridge["sendMessage"]>[0]) => {
      const envId = activeEnvironmentId;
      if (!envId) {
        throw new Error("Environment connection unavailable.");
      }
      const providers = activeServerConfig?.providers ?? [];
      const resolvedModel = resolveMiniOrbModelSelection(
        providers,
        configuredSubagentModelSelection,
      );
      if (!resolvedModel) {
        throw new Error("No coding-agent provider is configured or available for Mini-Orb.");
      }
      const label = input.label?.trim() || "Mini-Orb";
      miniOrbLabelRef.current = label;
      miniOrbDispatchedInSessionRef.current = true;
      setMiniOrbWatchedEnvId(envId);

      const existingResult = await readThreadProjection({
        environmentId: envId,
        input: { threadId: MINI_ORB_THREAD_ID },
      });
      const exists = existingResult._tag === "Success";
      const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const commandId = CommandId.make(`cmd-mini-orb-${nonce}`);
      const messageId = MessageId.make(`msg-mini-orb-${nonce}`);
      const messageText = buildMiniOrbMessageText({
        message: input.message,
        isInitial: !exists,
        uiContext: input.uiContext,
        activeProjectId: input.activeProjectId,
        activeThreadId: input.activeThreadId,
        workspaceCwd: input.workspaceCwd,
      });

      if (exists) {
        const dispatchResult = await runDispatchCommand({
          environmentId: envId,
          input: {
            type: "message.dispatch",
            commandId,
            createdBy: "user",
            creationSource: "web",
            threadId: MINI_ORB_THREAD_ID,
            messageId,
            text: messageText,
            attachments: [],
            modelSelection: resolvedModel.selection,
            deliveryIntent: "steer",
            dispatchMode: { type: "start_immediately" },
          },
        });
        if (dispatchResult._tag === "Failure") {
          throw new Error("Failed to send message to Mini-Orb.");
        }
      } else {
        const scratchResult = await runEnsureScratch({
          environmentId: envId,
          input: {},
        });
        if (scratchResult._tag !== "Success") {
          throw new Error("Failed to initialize Mini-Orb scratch workspace.");
        }
        const runtimeMode =
          activeServerConfig?.managedPolicy?.limits?.maxRuntimeMode ?? "full-access";
        const launchResult = await runLaunchThread({
          environmentId: envId,
          input: {
            commandId,
            creationSource: "web",
            threadId: MINI_ORB_THREAD_ID,
            reuseExistingThread: true,
            projectId: scratchResult.value.projectId,
            title: TrimmedNonEmptyString.make("Mini-Orb"),
            generateTitle: false,
            modelSelection: resolvedModel.selection,
            runtimeMode,
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId,
              text: messageText,
              attachments: [],
            },
          },
        });
        if (launchResult._tag === "Failure") {
          throw new Error("Failed to start Mini-Orb thread.");
        }
      }

      useLiveVoiceStore.getState().setActiveOrbSubagents([
        {
          runId: MINI_ORB_THREAD_ID,
          label,
          instanceId: resolvedModel.selection.instanceId,
          driver: resolvedModel.driver,
          providerName: resolvedModel.providerName,
          model: resolvedModel.selection.model,
          status: "running",
          statusText: label,
          startedAt: Date.now(),
        },
      ]);

      return {
        threadId: MINI_ORB_THREAD_ID,
        label,
        providerName: resolvedModel.providerName,
        model: resolvedModel.selection.model,
        created: !exists,
      };
    },
  );

  const readMiniOrbResponses = useStableCallback(
    async (input: Parameters<MiniOrbThreadBridge["readResponses"]>[0]) => {
      const envId = activeEnvironmentId;
      if (!envId) {
        return {
          exists: false,
          threadId: MINI_ORB_THREAD_ID,
          status: "idle" as const,
          latestRunStatus: null,
          turnCount: 0,
          messages: [],
        };
      }
      const result = await readThreadProjection({
        environmentId: envId,
        input: { threadId: MINI_ORB_THREAD_ID },
      });
      if (result._tag !== "Success") {
        return {
          exists: false,
          threadId: MINI_ORB_THREAD_ID,
          status: "idle" as const,
          latestRunStatus: null,
          turnCount: 0,
          messages: [],
        };
      }
      return summarizeMiniOrbForReadTool(result.value, input.limit);
    },
  );

  const interruptMiniOrbActiveRun = useStableCallback(async () => {
    const envId = activeEnvironmentId;
    if (!envId) return;
    let runId = miniOrbActiveRunIdRef.current;
    if (!runId) {
      const result = await readThreadProjection({
        environmentId: envId,
        input: { threadId: MINI_ORB_THREAD_ID },
      });
      if (result._tag === "Success") {
        runId =
          deriveMiniOrbRunSnapshot(
            result.value,
            miniOrbLabelRef.current,
            activeServerConfig?.providers ?? [],
          ).activeRun?.id ?? null;
      }
    }
    if (!runId) return;
    await runDispatchCommand({
      environmentId: envId,
      input: {
        type: "run.interrupt",
        commandId: CommandId.make(
          `cmd-mini-orb-stop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        ),
        threadId: MINI_ORB_THREAD_ID,
        runId,
      },
    });
  });

  const startSession = useStableCallback(
    (overrides?: {
      readonly startMuted?: boolean;
      readonly startSpeakerMuted?: boolean;
      readonly initialTextMessage?: string;
    }) => {
      if (!orbVisible) {
        void updateClientSettings({ liveVoiceOrbVisible: true });
      }
      if (!prepared) {
        useLiveVoiceStore.getState().setPhase("error", {
          errorMessage: gt`Connect to an environment before starting Orb.`,
          errorNeedsOpenAiKey: false,
        });
        return;
      }
      void liveVoiceController.start({
        prepared,
        provider: effectiveProvider,
        model: normalizeRealtimeVoiceModel(effectiveProvider, configuredModel),
        voice: normalizeRealtimeVoiceName(effectiveProvider, configuredVoice),
        speechRate: clampRealtimeVoiceSpeechRate(configuredSpeechRate),
        speechEagerness: configuredSpeechEagerness,
        thinkingLevel: configuredThinkingLevel,
        miniOrbEnabled,
        subagentModelSelection: configuredSubagentModelSelection,
        router,
        getRouteContext,
        getActiveWorkspaceCwd,
        ...(miniOrbEnabled
          ? {
              miniOrbBridge: {
                sendMessage: sendToMiniOrb,
                readResponses: readMiniOrbResponses,
                interruptActiveRun: interruptMiniOrbActiveRun,
              },
            }
          : {}),
        ...(overrides?.startMuted !== undefined ? { startMuted: overrides.startMuted } : {}),
        ...(overrides?.startSpeakerMuted !== undefined
          ? { startSpeakerMuted: overrides.startSpeakerMuted }
          : {}),
        ...(overrides?.initialTextMessage !== undefined
          ? { initialTextMessage: overrides.initialTextMessage }
          : {}),
      });
    },
  );

  const toggleDrawerSilently = useStableCallback(() => {
    const current = useLiveVoiceStore.getState();
    const opening = current.panelMode === "collapsed";
    current.setPanelMode(opening ? "drawer" : "collapsed");
    if (opening && prepared) {
      void liveVoiceController.hydrateConversation(prepared);
    }
  });

  const sendTextMessageFromPanel = useStableCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const current = useLiveVoiceStore.getState();
    if (current.phase === "active") {
      liveVoiceController.sendTextMessage(trimmed);
      return;
    }
    if (current.phase === "connecting") {
      liveVoiceController.queueTextMessage(trimmed);
      return;
    }
    if (current.phase === "error") {
      current.setPhase("idle");
    }
    // Typing in an idle transcript opens a silent text-only session (mic & speaker muted).
    startSession({
      startMuted: true,
      startSpeakerMuted: true,
      initialTextMessage: trimmed,
    });
  });

  const toggleSession = useStableCallback(() => {
    const now = performance.now();
    if (now - lastToggleAtRef.current < 180) return;
    lastToggleAtRef.current = now;
    const current = useLiveVoiceStore.getState().phase;
    if (current === "active" || current === "connecting") {
      liveVoiceController.stop();
    } else {
      startSession();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external Command Palette live-voice action events while mounted
  useEffect(() => {
    const handleAction = (action: LiveVoiceAction) => {
      switch (action._tag) {
        case "ToggleCall":
          toggleSession();
          break;
        case "StartCall":
          startSession();
          break;
        case "EndCall":
          liveVoiceController.stop();
          break;
        case "OpenPhoneView":
          if (useLiveVoiceStore.getState().phase === "idle") {
            startSession();
          }
          useLiveVoiceStore.getState().setPanelMode("phone");
          break;
        case "SendText":
          sendTextMessageFromPanel(action.text);
          break;
      }
    };
    actionListeners.add(handleAction);
    return () => {
      actionListeners.delete(handleAction);
    };
  }, [sendTextMessageFromPanel, startSession, toggleSession]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron desktop floating orb & global shortcut actions while mounted
  useEffect(() => {
    if (!desktopOrbBridge) return;
    const offAction = desktopOrbBridge.onAction((action: DesktopLiveVoiceOrbAction) => {
      switch (action) {
        case "toggleCall":
          toggleSession();
          break;
        case "startCall":
          if (useLiveVoiceStore.getState().phase === "error") {
            useLiveVoiceStore.getState().setPhase("idle");
          }
          startSession();
          break;
        case "stopCall":
          liveVoiceController.stop();
          break;
        case "toggleMute":
          liveVoiceController.toggleMute();
          break;
        case "toggleSpeakerMute":
          liveVoiceController.toggleSpeakerMuted();
          break;
        case "toggleCamera":
          void liveVoiceController.toggleCamera();
          break;
        case "toggleScreenShare":
          void liveVoiceController.toggleScreenShare();
          break;
        case "openDrawer":
          toggleDrawerSilently();
          break;
        case "openPhone":
          if (useLiveVoiceStore.getState().phase === "idle") {
            startSession();
          }
          useLiveVoiceStore.getState().setPanelMode("phone");
          break;
        case "togglePanelExpanded": {
          const current = useLiveVoiceStore.getState();
          current.setPanelMode(current.panelMode === "phone" ? "drawer" : "phone");
          break;
        }
        case "closePanel":
          useLiveVoiceStore.getState().setPanelMode("collapsed");
          break;
        case "removeOrb":
          liveVoiceController.stop();
          void updateClientSettings({ liveVoiceOrbVisible: false });
          break;
        case "dock":
          void updateClientSettings({ liveVoiceDesktopFloat: false });
          break;
        case "revealMain":
          break;
        case "appBlur":
          appFocusedRef.current = false;
          if (!desktopFloatingRef.current) {
            liveVoiceController.setBackgroundPaused(true);
          }
          break;
        case "appFocus":
          appFocusedRef.current = true;
          liveVoiceController.setBackgroundPaused(false);
          break;
      }
    });
    const offSendText = desktopOrbBridge.onSendText((text) => {
      sendTextMessageFromPanel(text);
    });
    const offPosition = desktopOrbBridge.onPosition((position) => {
      useLiveVoiceStore.getState().setDesktopOrbPosition(position);
    });
    return () => {
      offAction();
      offSendText();
      offPosition();
      useLiveVoiceStore.getState().setDesktopOrbPosition(null);
    };
  }, [
    desktopOrbBridge,
    sendTextMessageFromPanel,
    startSession,
    toggleDrawerSilently,
    toggleSession,
  ]);

  const panelOpenOnDesktop = panelMode !== "collapsed";
  const syncedTranscript = panelOpenOnDesktop ? transcript : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs discrete live orb state (and transcript only while the floating panel is open) to Electron
  useEffect(() => {
    if (!desktopOrbBridge) return;
    const visibleOnDesktop = desktopFloating && shouldRenderOrb;
    const mappedTranscript = syncedTranscript
      ? syncedTranscript.slice(-40).map((entry) =>
          entry.kind === "tool"
            ? {
                id: entry.id,
                kind: "tool" as const,
                name: entry.name,
                summary: entry.summary,
                status: entry.status,
                ...(entry.outputPreview !== undefined
                  ? { outputPreview: entry.outputPreview }
                  : {}),
              }
            : {
                id: entry.id,
                kind: entry.kind,
                text: entry.text,
                ...(entry.streaming !== undefined ? { streaming: entry.streaming } : {}),
              },
        )
      : undefined;

    const snapshot: DesktopLiveVoiceOrbState = {
      visible: visibleOnDesktop,
      phase,
      mood,
      activity,
      muted,
      backgroundPaused,
      speakerMuted,
      videoMode,
      supportsVideo,
      subagentCount: orbitingSubagentCount,
      subagentStatus: subagentStatusText,
      userSpeaking,
      userSpeechConfirmed,
      inputLevel: liveVoiceAudioTelemetry.inputLevel,
      outputLevel: liveVoiceAudioTelemetry.outputLevel,
      bass: liveVoiceAudioTelemetry.bass,
      mid: liveVoiceAudioTelemetry.mid,
      treble: liveVoiceAudioTelemetry.treble,
      panelOpen: panelOpenOnDesktop,
      panelExpanded: panelMode === "phone",
      startedAt,
      model,
      statusHint,
      toggleAccelerator: liveVoiceToggleAccelerator,
      ...(mappedTranscript !== undefined ? { transcript: mappedTranscript } : {}),
      ...(activeDance
        ? {
            danceId: activeDance.id,
            danceKind: activeDance.kind,
            danceDurationMs: activeDance.durationMs,
          }
        : {}),
    };

    void desktopOrbBridge.syncState(snapshot);
  }, [
    desktopOrbBridge,
    desktopFloating,
    shouldRenderOrb,
    panelOpenOnDesktop,
    phase,
    mood,
    activity,
    muted,
    backgroundPaused,
    speakerMuted,
    videoMode,
    supportsVideo,
    orbitingSubagentCount,
    subagentStatusText,
    userSpeaking,
    userSpeechConfirmed,
    activeDance,
    panelMode,
    startedAt,
    model,
    statusHint,
    liveVoiceToggleAccelerator,
    syncedTranscript,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- streams lightweight audio telemetry deltas at 20Hz while live without re-sending transcript arrays
  useEffect(() => {
    if (!desktopOrbBridge || !desktopFloating || !shouldRenderOrb || !isLive) return;
    let lastIn = -1;
    let lastOut = -1;
    let lastBass = -1;
    let lastMid = -1;
    let lastTreble = -1;

    const timer = window.setInterval(() => {
      const inLvl = liveVoiceAudioTelemetry.inputLevel;
      const outLvl = liveVoiceAudioTelemetry.outputLevel;
      const bass = liveVoiceAudioTelemetry.bass;
      const mid = liveVoiceAudioTelemetry.mid;
      const treble = liveVoiceAudioTelemetry.treble;
      if (
        Math.abs(inLvl - lastIn) < 0.01 &&
        Math.abs(outLvl - lastOut) < 0.01 &&
        Math.abs(bass - lastBass) < 0.01 &&
        Math.abs(mid - lastMid) < 0.01 &&
        Math.abs(treble - lastTreble) < 0.01
      ) {
        return;
      }
      lastIn = inLvl;
      lastOut = outLvl;
      lastBass = bass;
      lastMid = mid;
      lastTreble = treble;

      const store = useLiveVoiceStore.getState();
      const liveNow = store.phase === "active" || store.phase === "connecting";
      void desktopOrbBridge.syncState({
        visible: true,
        phase: store.phase,
        mood: store.mood,
        activity: store.activity,
        muted: store.muted,
        backgroundPaused: store.backgroundPaused,
        speakerMuted: store.speakerMuted,
        videoMode: store.videoMode,
        supportsVideo: store.supportsVideo,
        subagentCount: orbitingSubagentCountRef.current,
        subagentStatus: subagentStatusTextRef.current,
        userSpeaking: store.userSpeaking,
        userSpeechConfirmed: store.userSpeechConfirmed,
        inputLevel: inLvl,
        outputLevel: outLvl,
        bass,
        mid,
        treble,
        panelOpen: liveNow && store.panelMode !== "collapsed",
        panelExpanded: store.panelMode === "phone",
        startedAt: store.startedAt,
        model: store.model,
        statusHint: store.statusHint,
        ...(store.activeDance
          ? {
              danceId: store.activeDance.id,
              danceKind: store.activeDance.kind,
              danceDurationMs: store.activeDance.durationMs,
            }
          : {}),
      });
    }, 50);
    return () => {
      window.clearInterval(timer);
    };
  }, [desktopOrbBridge, desktopFloating, shouldRenderOrb, isLive]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards programmatic AI spatial orb moves to the floating desktop orb window
  useEffect(() => {
    if (!desktopOrbBridge || !desktopFloating || !orbPosition.animated) return;
    void desktopOrbBridge.moveTo({
      x: orbPosition.x,
      y: orbPosition.y,
      animated: true,
      space: "viewport",
    });
  }, [desktopOrbBridge, desktopFloating, orbPosition]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives custom sandboxed orb expressions on desktop floating window or web 60fps RAF loop
  useEffect(() => {
    if (!activeExpression) {
      liveVoiceAudioTelemetry.expression = null;
      return;
    }
    if (desktopFloating && desktopOrbBridge) {
      liveVoiceAudioTelemetry.expression = null;
      void desktopOrbBridge.express(activeExpression.track);
      return;
    }
    let cancelled = false;
    let rafId = 0;
    let prevX = activeExpression.track.frames[0]?.x ?? useLiveVoiceStore.getState().orbPosition.x;
    let prevY = activeExpression.track.frames[0]?.y ?? useLiveVoiceStore.getState().orbPosition.y;
    let prevMs = performance.now();
    const startMs = performance.now();

    const tick = (now: number) => {
      if (cancelled || dragStateRef.current?.moved) {
        liveVoiceAudioTelemetry.expression = null;
        return;
      }
      const dt = Math.max(0.004, Math.min(0.05, (now - prevMs) / 1000));
      prevMs = now;
      const sample = sampleOrbExpressionTrack(activeExpression.track, now - startMs);
      const vx = (sample.x - prevX) / dt;
      const vy = (sample.y - prevY) / dt;
      prevX = sample.x;
      prevY = sample.y;

      const store = useLiveVoiceStore.getState();
      if (sample.done) {
        liveVoiceAudioTelemetry.dragVx = 0;
        liveVoiceAudioTelemetry.dragVy = 0;
        liveVoiceAudioTelemetry.expression = null;
        store.setOrbPosition(sample.x, sample.y, false);
        if (store.activeExpression?.track.id === activeExpression.track.id) {
          store.clearExpression();
        }
        return;
      }

      liveVoiceAudioTelemetry.dragVx = vx;
      liveVoiceAudioTelemetry.dragVy = vy;
      liveVoiceAudioTelemetry.expression = sample.expr;
      store.setOrbPosition(sample.x, sample.y, false);
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      liveVoiceAudioTelemetry.dragVx = 0;
      liveVoiceAudioTelemetry.dragVy = 0;
      liveVoiceAudioTelemetry.expression = null;
    };
  }, [activeExpression, desktopFloating, desktopOrbBridge]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes/stops any departing call first, clears stale drawer history, then hydrates the active environment
  useEffect(() => {
    const storePhase = useLiveVoiceStore.getState().phase;
    const boundEnvId = liveVoiceController.getActiveEnvironmentId();
    if (
      (storePhase === "active" || storePhase === "connecting") &&
      boundEnvId &&
      activeEnvironmentId &&
      boundEnvId !== activeEnvironmentId
    ) {
      liveVoiceController.stop();
    }
    if (!prepared || (activeEnvironmentId && prepared.environmentId !== activeEnvironmentId)) {
      liveVoiceController.resetTranscriptForEnvironment(activeEnvironmentId);
      return;
    }
    void liveVoiceController.hydrateConversation(prepared);
  }, [activeEnvironmentId, prepared]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pauses Orb mic/responses whenever the web tab loses foreground focus (Electron uses native appBlur/appFocus)
  useEffect(() => {
    if (desktopOrbBridge) return;
    const syncForeground = () => {
      const isBackground = document.visibilityState === "hidden" || !document.hasFocus();
      liveVoiceController.setBackgroundPaused(isBackground);
    };
    const onBlur = () => liveVoiceController.setBackgroundPaused(true);
    const onFocus = () =>
      liveVoiceController.setBackgroundPaused(document.visibilityState === "hidden");
    syncForeground();
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", syncForeground);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", syncForeground);
    };
  }, [desktopOrbBridge]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- watches threads Orb launched or messaged and notifies Orb as soon as they finish working
  useEffect(() => {
    if (phase !== "active" || watchedThreads.length === 0) return;
    let recheckTimer: number | null = null;

    const inspectWatched = () => {
      const now = Date.now();
      let needsRecheck = false;
      const latestWatched = useLiveVoiceStore.getState().watchedThreads;

      for (const entry of latestWatched) {
        const scopedKey = `${entry.environmentId}:${entry.threadId}`;
        const shell = threadStatusSnapshot.statusByScopedThreadKey.get(scopedKey);
        if (!shell) {
          if (now - entry.addedAt < 10_000) needsRecheck = true;
          continue;
        }
        if (isThreadStatusRunning(shell.status)) {
          if (!entry.sawRunning) {
            useLiveVoiceStore
              .getState()
              .markWatchedThreadRunning(entry.environmentId, entry.threadId);
          }
          continue;
        }

        const settledAfterDelay = now - entry.addedAt >= 2600;
        if (!entry.sawRunning && !settledAfterDelay) {
          needsRecheck = true;
          continue;
        }

        if (notifyingThreadIdsRef.current.has(scopedKey)) continue;
        notifyingThreadIdsRef.current.add(scopedKey);
        useLiveVoiceStore.getState().unwatchThread(entry.environmentId, entry.threadId);

        const finalTitle = shell.title || entry.title;
        const finalStatus = shell.status;
        const watchedEnvId = shell.environmentId;
        const watchedThreadId = shell.threadId;
        const originatingSessionGen = liveVoiceController.getSessionGeneration();

        void (async () => {
          let summary = "";
          try {
            const projectionResult = await readThreadProjection({
              environmentId: watchedEnvId,
              input: { threadId: watchedThreadId },
            });
            if (projectionResult._tag === "Success") {
              const lastProjected = [...projectionResult.value.visibleTurnItems]
                .reverse()
                .find(
                  (projected) =>
                    projected.item.type === "assistant_message" &&
                    typeof projected.item.text === "string" &&
                    projected.item.text.trim().length > 0,
                );
              if (lastProjected && lastProjected.item.type === "assistant_message") {
                summary = lastProjected.item.text.replace(/\s+/g, " ").trim().slice(0, 260);
              }
            }
          } catch {
            // Fall back to status-only notification if thread projection read fails.
          }
          if (
            liveVoiceController.getSessionGeneration() !== originatingSessionGen ||
            liveVoiceController.getActiveEnvironmentId() !== watchedEnvId
          ) {
            return;
          }
          liveVoiceController.notifyThreadFinished({
            threadId: entry.threadId,
            title: finalTitle,
            status: finalStatus,
            summary,
          });
        })().finally(() => {
          notifyingThreadIdsRef.current.delete(scopedKey);
        });
      }

      if (needsRecheck) {
        recheckTimer = window.setTimeout(inspectWatched, 2700);
      }
    };

    inspectWatched();
    return () => {
      if (recheckTimer !== null) {
        window.clearTimeout(recheckTimer);
      }
    };
  }, [phase, watchedThreads, threadStatusSnapshot, readThreadProjection]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops listening immediately whenever Orb is not visible on screen (hidden, unmounted, or docked in a hidden/minimized tab or window)
  useEffect(() => {
    const stopIfInvisible = () => {
      const currentPhase = useLiveVoiceStore.getState().phase;
      if (currentPhase !== "active" && currentPhase !== "connecting") return;
      if (hidden || (!desktopFloating && document.visibilityState === "hidden")) {
        liveVoiceController.stop();
      }
    };

    stopIfInvisible();

    if (desktopFloating) return;
    document.addEventListener("visibilitychange", stopIfInvisible);
    window.addEventListener("pagehide", stopIfInvisible);
    return () => {
      document.removeEventListener("visibilitychange", stopIfInvisible);
      window.removeEventListener("pagehide", stopIfInvisible);
    };
  }, [desktopFloating, hidden]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops listening when the host layout unmounts (e.g. navigating out to /pair or /welcome)
  useEffect(() => {
    return () => {
      const currentPhase = useLiveVoiceStore.getState().phase;
      if (currentPhase === "active" || currentPhase === "connecting") {
        liveVoiceController.stop();
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hides the floating desktop orb cleanly when this host unmounts
  useEffect(() => {
    if (!desktopOrbBridge) return;
    return () => {
      void desktopOrbBridge.syncState({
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
      });
    };
  }, [desktopOrbBridge]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the global liveVoice.toggle keyboard command for the lifetime of this host
  useEffect(() => {
    return registerCommands(
      {
        "liveVoice.toggle": (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (event.repeat) return;
          toggleSession();
        },
      },
      {},
    );
  }, [toggleSession]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window resize events to clamp the floating orb within the viewport
  useEffect(() => {
    const onResize = () => {
      const current = useLiveVoiceStore.getState().orbPosition;
      const clamped = clampOrbPosition(current.x, current.y);
      if (clamped.x !== current.x || clamped.y !== current.y) {
        useLiveVoiceStore.getState().setOrbPosition(clamped.x, clamped.y, false);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    useLiveVoiceStore.getState().clearExpression();
    const current = useLiveVoiceStore.getState().orbPosition;
    const bhSide: "left" | "right" =
      typeof window !== "undefined" && current.x >= window.innerWidth / 2 ? "left" : "right";
    const bhCenter = getWebBlackHoleCenter(bhSide);
    const startDist = Math.hypot(current.x - bhCenter.x, current.y - bhCenter.y);
    dragPhysicsRef.current.x = current.x;
    dragPhysicsRef.current.y = current.y;
    dragPhysicsRef.current.vx = 0;
    dragPhysicsRef.current.vy = 0;
    dragPhysicsRef.current.swallowing = false;
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: current.x,
      originY: current.y,
      targetX: current.x,
      targetY: current.y,
      startedAtMs: performance.now(),
      blackHoleSide: bhSide,
      blackHoleArmed: startDist >= BLACK_HOLE_CAPTURE_RADIUS + 16,
      captured: false,
      moved: false,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 6) {
      drag.moved = true;
      setBlackHoleUi((prev) => ({
        ...prev,
        visible: true,
        side: drag.blackHoleSide,
        proximity: 0,
        captured: false,
        swallowProgress: 0,
      }));
      startDragPhysics();
    }
    if (drag.moved) {
      drag.targetX = drag.originX + dx;
      drag.targetY = drag.originY + dy;
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (drag.moved) {
      const physics = dragPhysicsRef.current;
      if (drag.captured) {
        const bhCenter = getWebBlackHoleCenter(drag.blackHoleSide);
        physics.swallowing = true;
        physics.swallowStartMs = performance.now();
        physics.swallowFromX = physics.x;
        physics.swallowFromY = physics.y;
        physics.swallowTargetX = bhCenter.x;
        physics.swallowTargetY = bhCenter.y;
        physics.vx = 0;
        physics.vy = 0;
        startDragPhysics();
        return;
      }
      setBlackHoleUi((prev) => ({
        ...prev,
        visible: false,
        proximity: 0,
        captured: false,
        swallowProgress: 0,
      }));
      const speed = Math.hypot(physics.vx, physics.vy);
      if (speed > MAX_DRAG_COAST_SPEED) {
        const scale = MAX_DRAG_COAST_SPEED / speed;
        physics.vx *= scale;
        physics.vy *= scale;
      }
      if (Math.hypot(physics.vx, physics.vy) >= DRAG_SETTLE_SPEED) {
        startDragPhysics();
      } else {
        stopDragPhysics();
      }
      return;
    }

    if (isLive) {
      const nowMs = performance.now();
      if (nowMs - lastLiveOrbToggleAtRef.current < 260) return;
      lastLiveOrbToggleAtRef.current = nowMs;
      toggleDrawerSilently();
      return;
    }
    if (pendingOrbClickTimerRef.current !== null) {
      window.clearTimeout(pendingOrbClickTimerRef.current);
      pendingOrbClickTimerRef.current = null;
      toggleDrawerSilently();
      return;
    }
    pendingOrbClickTimerRef.current = window.setTimeout(() => {
      pendingOrbClickTimerRef.current = null;
      const latest = useLiveVoiceStore.getState();
      if (latest.phase === "active" || latest.phase === "connecting") {
        toggleDrawerSilently();
        return;
      }
      if (latest.phase === "error") {
        latest.setPhase("idle");
      }
      startSession();
    }, 240);
  };

  const orbSize = isLive ? 96 : 56;
  const preferLeft = typeof window !== "undefined" && orbPosition.x > window.innerWidth / 2;
  const swallowScale =
    blackHoleUi.swallowProgress > 0
      ? Math.max(0.02, 1 - Math.pow(blackHoleUi.swallowProgress, 1.6))
      : 1 - blackHoleUi.proximity * 0.16;
  const swallowRotateDeg = blackHoleUi.swallowProgress * blackHoleUi.swallowProgress * 630;
  const swallowOpacity =
    blackHoleUi.swallowProgress > 0
      ? Math.max(0, 1 - Math.pow(blackHoleUi.swallowProgress, 2.2))
      : 1;

  return (
    <>
      <LiveVoiceCanvasOverlay />
      <LiveVoiceSpotlight />
      <LiveVoiceVisualCard />
      <LiveVoiceCallPanel onSendText={sendTextMessageFromPanel} />
      {!desktopFloating ? (
        <LiveVoiceBlackHole
          visible={blackHoleUi.visible}
          side={blackHoleUi.side}
          proximity={blackHoleUi.proximity}
          captured={blackHoleUi.captured}
          swallowProgress={blackHoleUi.swallowProgress}
          pullAngle={blackHoleUi.pullAngle}
          warpFlareId={blackHoleUi.warpFlareId}
        />
      ) : null}

      {shouldRenderOrb && !desktopFloating ? (
        <div
          data-live-voice-root
          className="fixed left-0 top-0 z-98 select-none [-webkit-app-region:no-drag]"
          style={{
            transform: `translate3d(${Math.round(orbPosition.x - orbSize / 2)}px, ${Math.round(orbPosition.y - orbSize / 2)}px, 0) scale(${swallowScale.toFixed(3)}) rotate(${swallowRotateDeg.toFixed(1)}deg)`,
            opacity: swallowOpacity,
            transition: orbPosition.animated
              ? "transform 680ms cubic-bezier(0.22, 1, 0.36, 1)"
              : "none",
          }}
        >
          <div className="relative flex items-center justify-center">
            <button
              type="button"
              data-testid="live-voice-orb"
              aria-label={isLive ? gt`Open Orb` : gt`Start Orb`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              className="relative flex cursor-grab items-center justify-center overflow-visible rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
              style={{ width: orbSize, height: orbSize }}
            >
              <EtherealOrbCanvas
                size={orbSize}
                mood={mood}
                activity={activity}
                muted={muted || backgroundPaused}
                animated={isLive}
                connecting={phase === "connecting"}
                dragging={dragMotionActive}
                userSpeaking={userSpeaking}
                activeDance={activeDance}
                subagentCount={orbitingSubagentCount}
              />
            </button>

            {phase === "connecting" ||
            (phase === "active" &&
              (backgroundPaused ||
                activity === "tool" ||
                (activity === "thinking" && showThinkingLabel))) ||
            Boolean(subagentStatusText) ||
            orbitingSubagentCount > 0 ? (
              <LiveVoicePillLabel
                testId="live-voice-orb-status"
                live
                className="absolute top-full left-1/2 mt-1.5 -translate-x-1/2"
                label={
                  phase === "connecting" ? (
                    <T>Manifesting...</T>
                  ) : phase === "active" && backgroundPaused ? (
                    <T>Paused</T>
                  ) : phase === "active" && activity === "tool" ? (
                    <T>Working...</T>
                  ) : phase === "active" && activity === "thinking" && showThinkingLabel ? (
                    <T>Thinking...</T>
                  ) : subagentStatusText ? (
                    subagentStatusText
                  ) : orbitingSubagentCount === 1 ? (
                    <T>1 subagent</T>
                  ) : (
                    gt`${{ count: orbitingSubagentCount }} subagents`
                  )
                }
              />
            ) : null}

            {phase === "error" && errorMessage ? (
              <div
                role="alert"
                className="absolute bottom-full mb-2 w-72 rounded-2xl border border-border/80 bg-popover/96 p-3 text-popover-foreground shadow-xl backdrop-blur-xl"
                style={preferLeft ? { right: 0 } : { left: 0 }}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <AudioLinesIcon className="size-3.5 text-primary" />
                    <T>Orb</T>
                  </div>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Dismiss`}
                    onClick={() => useLiveVoiceStore.getState().setPhase("idle")}
                  >
                    <XIcon className="size-3" />
                  </Button>
                </div>
                <p className="mt-1.5 text-xs text-muted-foreground">{errorMessage}</p>
                <div className="mt-2.5 flex items-center gap-1.5">
                  {errorNeedsOpenAiKey ? (
                    <Button
                      type="button"
                      size="xs"
                      onClick={() => {
                        useLiveVoiceStore.getState().setPhase("idle");
                        void router.navigate({ to: "/settings/voice" });
                      }}
                    >
                      <KeyRoundIcon className="size-3" />
                      <span>
                        <T>Open Voice Settings</T>
                      </span>
                    </Button>
                  ) : (
                    <Button type="button" size="xs" onClick={() => startSession()}>
                      <T>Try again</T>
                    </Button>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {desktopFloating && phase === "error" && errorMessage ? (
        <div
          data-live-voice-root
          role="alert"
          className="fixed bottom-4 right-4 z-98 w-72 rounded-2xl border border-border/80 bg-popover/96 p-3 text-popover-foreground shadow-xl backdrop-blur-xl"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <AudioLinesIcon className="size-3.5 text-primary" />
              <T>Orb</T>
            </div>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Dismiss`}
              onClick={() => useLiveVoiceStore.getState().setPhase("idle")}
            >
              <XIcon className="size-3" />
            </Button>
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground">{errorMessage}</p>
          <div className="mt-2.5 flex items-center gap-1.5">
            {errorNeedsOpenAiKey ? (
              <Button
                type="button"
                size="xs"
                onClick={() => {
                  useLiveVoiceStore.getState().setPhase("idle");
                  void router.navigate({ to: "/settings/voice" });
                }}
              >
                <KeyRoundIcon className="size-3" />
                <span>
                  <T>Open Voice Settings</T>
                </span>
              </Button>
            ) : (
              <Button type="button" size="xs" onClick={() => startSession()}>
                <T>Try again</T>
              </Button>
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}
