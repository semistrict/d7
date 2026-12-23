import {
  MessageId,
  NodeId,
  PositiveInt,
  ProjectId,
  ProviderSessionId,
  type ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER, PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { type RuntimeMode, isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import {
  MINI_ORB_THREAD_ID,
  type OrbClientToolResponseRequest,
  type OrbSubagentCancelRequest,
  type OrbSubagentCancelResult,
  type OrbSubagentEvent,
  type OrbSubagentPollRequest,
  type OrbSubagentPollResponse,
  type OrbSubagentRunSnapshot,
  type OrbSubagentStartRequest,
  type OrbSubagentStartResult,
  type OrbSubagentStatusResult,
  RealtimeVoiceError,
  isMiniOrbThreadId,
} from "@t3tools/contracts/realtimeVoice";
import { type ServerProvider, isProviderAvailable } from "@t3tools/contracts/server";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const ORB_WORKSPACE_DIR_NAME = "orb-workspace";
const MAX_EVENT_BUFFER = 256;
const CLIENT_TOOL_TIMEOUT = Duration.seconds(45);
const SUBAGENT_MAX_RUNTIME = Duration.minutes(8);
const DEFAULT_POLL_WAIT_MS = 20_000;
const MAX_POLL_WAIT_MS = 25_000;

const PROVIDER_FALLBACK_ORDER: ReadonlyArray<string> = [
  "claudeAgent",
  "codex",
  "antigravity",
  "cursor",
  "opencode",
  "pi",
  "grok",
  "kiro",
  "muse",
];

const PREFERRED_MODEL_PATTERNS_BY_DRIVER: Readonly<Record<string, ReadonlyArray<RegExp>>> = {
  claudeAgent: [
    /claude-sonnet-5/i,
    /claude-sonnet-4-6/i,
    /claude-sonnet-4-5/i,
    /claude-opus-5/i,
    /claude-opus-4-6/i,
    /sonnet/i,
    /opus/i,
  ],
  codex: [/gpt-6-astra/i, /gpt-5\.4/i, /gpt-5\.3-codex/i, /gpt-5/i],
  antigravity: [/antigravity-default/i, /gemini-4.*high/i, /gemini-3.*pro/i, /pro/i],
  cursor: [/^auto$/i, /sonnet/i, /opus/i, /composer/i],
  opencode: [/claude.*sonnet/i, /gpt-5/i, /opus/i],
};

function pickReasonableModelForProvider(provider: ServerProvider): string {
  const models = provider.models;
  const driver = provider.driver;
  const patterns = PREFERRED_MODEL_PATTERNS_BY_DRIVER[driver] ?? [];
  for (const pattern of patterns) {
    const match = models.find((m) => pattern.test(m.slug));
    if (match) return match.slug;
  }
  const driverDefault = DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKind.make(driver)];
  if (driverDefault) {
    if (models.length === 0 || models.some((m) => m.slug === driverDefault)) {
      return driverDefault;
    }
  }
  const nonLite = models.find((m) => !/haiku|mini|nano|flash-lite|spark/i.test(m.slug));
  if (nonLite) return nonLite.slug;
  if (models[0]) return models[0].slug;
  return driverDefault ?? "default";
}

export interface ResolvedOrbSubagentCandidate {
  readonly selection: ModelSelection;
  readonly provider: ServerProvider;
  readonly providerName: string;
}

function providerDisplayNameFor(provider: ServerProvider): string {
  return (
    provider.displayName ||
    PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(provider.driver)] ||
    provider.driver
  );
}

function pickAlternateModelForProvider(
  provider: ServerProvider,
  excludeSlug: string,
): string | null {
  const models = provider.models.filter((m) => m.slug !== excludeSlug);
  const patterns = PREFERRED_MODEL_PATTERNS_BY_DRIVER[provider.driver] ?? [];
  for (const pattern of patterns) {
    const match = models.find((m) => pattern.test(m.slug));
    if (match) return match.slug;
  }
  const nonLite = models.find((m) => !/haiku|mini|nano|flash-lite|spark/i.test(m.slug));
  return nonLite?.slug ?? null;
}

export function resolveOrbSubagentCandidates(
  providers: ReadonlyArray<ServerProvider>,
  preferred: ModelSelection | null | undefined,
): ReadonlyArray<ResolvedOrbSubagentCandidate> {
  const available = providers.filter(
    (p) => p.enabled && isProviderAvailable(p) && p.driver !== "replay",
  );
  if (available.length === 0) return [];

  if (preferred) {
    const matched = available.find((p) => p.instanceId === preferred.instanceId);
    if (!matched) {
      return [];
    }
    return [
      {
        selection: preferred,
        provider: matched,
        providerName: providerDisplayNameFor(matched),
      },
    ];
  }

  const ordered = [...available].toSorted((a, b) => {
    const rankA = PROVIDER_FALLBACK_ORDER.indexOf(a.driver);
    const rankB = PROVIDER_FALLBACK_ORDER.indexOf(b.driver);
    const effA = rankA === -1 ? 999 : rankA;
    const effB = rankB === -1 ? 999 : rankB;
    if (effA !== effB) return effA - effB;
    return a.instanceId.localeCompare(b.instanceId);
  });

  const candidates: Array<ResolvedOrbSubagentCandidate> = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const provider = ordered[i]!;
    const primaryModel = pickReasonableModelForProvider(provider);
    const providerName = providerDisplayNameFor(provider);
    candidates.push({
      selection: { instanceId: provider.instanceId, model: primaryModel },
      provider,
      providerName,
    });
    if (i === 0) {
      const altModel = pickAlternateModelForProvider(provider, primaryModel);
      if (altModel) {
        candidates.push({
          selection: { instanceId: provider.instanceId, model: altModel },
          provider,
          providerName,
        });
      }
    }
  }
  return candidates;
}

export function resolveOrbSubagentSelection(
  providers: ReadonlyArray<ServerProvider>,
  preferred: ModelSelection | null | undefined,
): ResolvedOrbSubagentCandidate | null {
  return resolveOrbSubagentCandidates(providers, preferred)[0] ?? null;
}

function isRetryableQuotaOrRateLimitFailure(
  errorText: string | undefined,
  failureClass?: string,
): boolean {
  if (failureClass === "usage_limit") return true;
  if (!errorText) return false;
  return /\b429\b|rate[_\s-]?limit|cooling down|quota|overloaded|capacity|too many requests/i.test(
    errorText,
  );
}

const ORB_TOOL_STATUS_LABELS: Readonly<Record<string, string>> = {
  orb_show_visual: "Building visual card...",
  orb_dismiss_visual: "Closing visual card...",
  orb_draw_on_screen: "Drawing on screen...",
  orb_preview_drawing: "Previewing drawing...",
  orb_clear_drawings: "Clearing drawings...",
  orb_express_orb: "Animating Orb...",
  orb_preview_orb_expression: "Previewing animation...",
  orb_whistle_orb: "Playing synth...",
  orb_get_ui_context: "Inspecting screen...",
  orb_point_to_element: "Highlighting UI...",
  orb_move_orb: "Moving Orb...",
  orb_scroll_ui: "Scrolling view...",
  orb_interact_ui: "Interacting with UI...",
  orb_navigate_ui: "Navigating...",
  orb_set_orb_mood: "Updating Orb mood...",
  orb_dance_orb: "Dancing...",
  orb_list_projects: "Listing projects...",
  orb_list_threads: "Checking open threads...",
  orb_read_thread: "Reading thread...",
  orb_create_thread: "Starting workspace thread...",
  orb_send_to_thread: "Messaging thread...",
  orb_interrupt_thread: "Interrupting thread...",
  orb_search_orb_history: "Searching Orb history...",
  orb_file_system_issue: "Filing system issue...",
  orb_list_system_issues: "Reading system issues...",
  orb_d7_list_workstreams: "Listing workstreams...",
  orb_d7_create_workstream: "Creating workstream...",
  orb_d7_get_workstream: "Reading workstream...",
  orb_d7_update_workstream: "Updating workstream...",
  orb_d7_add_workstream_item: "Adding workstream item...",
  orb_d7_link_workstream_thread: "Linking thread to workstream...",
  orb_d7_suggest_task: "Suggesting task...",
  orb_d7_schedule_rollout: "Scheduling rollout...",
  orb_d7_list_tasks: "Listing team tasks...",
};

function cleanToolLabel(rawName: string | null): string {
  if (!rawName) return "Working...";
  const stripped = rawName.replace(/^mcp__[^_]+__/, "");
  const mapped = ORB_TOOL_STATUS_LABELS[stripped];
  if (mapped) return mapped;
  const lower = stripped.toLowerCase();
  if (lower.includes("read") || lower === "view_file") return "Reading files...";
  if (lower.includes("grep") || lower.includes("search") || lower.includes("find")) {
    return "Searching code...";
  }
  if (lower.includes("write") || lower.includes("edit")) return "Writing file...";
  if (lower.includes("bash") || lower.includes("command") || lower.includes("shell")) {
    return "Running command...";
  }
  return `Using ${stripped}...`;
}

function summarizeTurnItemStatus(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "reasoning": {
      const firstHeading = /\*\*([^*\n]{3,60})\*\*/.exec(item.text)?.[1]?.trim();
      if (firstHeading) return `${firstHeading}...`;
      return "Thinking deeply...";
    }
    case "dynamic_tool":
      return cleanToolLabel(item.toolName);
    case "command_execution": {
      const cmd = item.input.trim().split(/\s+/).slice(0, 3).join(" ");
      return cmd ? `Running ${cmd.slice(0, 36)}...` : "Running command...";
    }
    case "file_search":
      return item.pattern ? `Searching ${item.pattern.slice(0, 28)}...` : "Searching files...";
    case "web_search":
      return "Searching web...";
    case "file_change":
      return `Editing ${item.fileName.split("/").at(-1) ?? item.fileName}...`;
    case "assistant_message":
      return item.streaming ? "Writing response..." : null;
    default:
      return null;
  }
}

const RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;

function candidateCooldownKey(candidate: ResolvedOrbSubagentCandidate): string {
  return `${candidate.selection.instanceId}::${candidate.selection.model}`;
}

function buildOrbSubagentPrompt(input: {
  readonly task: string;
  readonly orbWorkspaceDir: string;
  readonly workspaceCwd?: string | null;
  readonly uiContext?: string;
}): string {
  const sections: Array<string> = [
    "You are an internal Orb Subagent running on behalf of Orb (the real-time voice companion inside Dockyard 7 / T3 Code).",
    "You have deep reasoning, coding, and creative capabilities PLUS direct MCP tools (`orb_*`) that control Orb's live canvas, visual cards, custom animations, polyphonic synth, and UI right in front of the user!",
    "",
    "Key guidelines:",
    "- CRITICAL FOR WRITTEN SUMMARIES & VISUALS: Whenever the user or task asks to show something visually, create a written summary/notes/table/checklist/card/diagram/code snippet, or put text on screen, you MUST call `orb_show_visual` (with `kind: 'markdown'` or `kind: 'html'`) so it actually pops up on the user's screen! Never just return written text in your final reply without calling `orb_show_visual` first.",
    "- Use the `orb_*` MCP tools directly whenever the task involves showing a visual/diagram/written card (`orb_show_visual`), drawing neon shapes/illustrations across the whole screen (`orb_draw_on_screen`, and `orb_preview_drawing` to inspect complex art first), playing real polyphonic synth music or whistles (`orb_whistle_orb` with `analog`, `whistle`, `bell`, `pluck`, or `pad` patches and ABC sheet music with chords `[CEG]`), choreographing custom Orb expressions (`orb_express_orb`, `orb_preview_orb_expression`), inspecting/guiding the live UI (`orb_get_ui_context`, `orb_point_to_element`, `orb_move_orb`, `orb_interact_ui`, `orb_navigate_ui`, `orb_scroll_ui`), or inspecting/managing projects, open threads, and Orb history (`orb_list_projects`, `orb_list_threads`, `orb_read_thread`, `orb_search_orb_history`, `orb_create_thread`, `orb_send_to_thread`, `orb_interrupt_thread`).",
    "- System issues: you also have `orb_file_system_issue` and `orb_list_system_issues` to file or inspect bugs/friction about Orb, mini-orbs, voice, UI, or Dockyard 7 / T3 Code itself in the persistent local system issues log.",
    "- Dockyard 7 workstreams, tasks & rollouts: you also have `orb_d7_list_workstreams`, `orb_d7_create_workstream`, `orb_d7_get_workstream`, `orb_d7_update_workstream`, `orb_d7_add_workstream_item`, `orb_d7_link_workstream_thread`, `orb_d7_suggest_task`, `orb_d7_schedule_rollout`, and `orb_d7_list_tasks` to manage shared workstreams, skill notes, follow-up tasks, and multi-stage rollouts.",
    "- For `orb_show_visual` with `kind: 'html'`, craft crisp, well-proportioned, self-contained HTML/SVG diagrams or rich summary cards using the injected CSS theme variables (`--bg`, `--fg`, `--muted`, `--border`, `--accent`). For clean written summaries, `kind: 'markdown'` or a crisp styled `kind: 'html'` card both look great.",
    "- For `orb_draw_on_screen`, you have the ENTIRE screen (`x: 0..1`, `y: 0..1`, `size`/`width`/`height` up to `0.9` of screen or pixels). Use `clearPrevious: true` if replacing an older drawing.",
    `- Your scratch working directory is \`${input.orbWorkspaceDir}\`. Keep any temporary files inside it.`,
    ...(input.workspaceCwd
      ? [
          `- The user's active project workspace path is \`${input.workspaceCwd}\`. You may read/inspect files there if the task asks about their codebase (do not make destructive edits unless explicitly asked).`,
        ]
      : []),
    "- When finished, reply with a concise 1-2 sentence summary for Orb to speak. If you already displayed a visual card with `orb_show_visual`, explicitly say so (e.g. 'Displayed the written summary card on screen covering ...') so Orb gives a brief cue instead of reading the whole card aloud.",
  ];

  if (input.uiContext && input.uiContext.trim().length > 0) {
    sections.push("", "Current UI snapshot when Orb delegated this task:", input.uiContext.trim());
  }

  sections.push("", "Task from Orb:", input.task.trim());
  return sections.join("\n");
}

function buildOrbFollowUpPrompt(input: {
  readonly task: string;
  readonly workspaceCwd?: string | null;
  readonly uiContext?: string;
}): string {
  const sections: Array<string> = [];
  if (input.workspaceCwd) {
    sections.push(`Active project workspace path: \`${input.workspaceCwd}\``);
  }
  if (input.uiContext && input.uiContext.trim().length > 0) {
    sections.push("Current UI snapshot:", input.uiContext.trim());
  }
  sections.push("Follow-up task from Orb:", input.task.trim());
  return sections.join("\n\n");
}

export interface OrbClientToolCallOutcome {
  readonly ok: boolean;
  readonly outputJson: string;
  readonly previewImageDataUrl?: string;
}

interface PendingClientToolCall {
  readonly requestId: string;
  readonly runId: string;
  readonly clientId: string;
  readonly deferred: Deferred.Deferred<OrbClientToolCallOutcome>;
}

interface BufferedOrbEvent {
  readonly event: OrbSubagentEvent;
  readonly targetClientId?: string;
}

interface ActiveRunEntry {
  snapshot: OrbSubagentRunSnapshot;
  readonly clientId: string;
  readonly sourceProjectId?: ProjectId;
  readonly sourceThreadId?: ThreadId;
  threadId: ThreadId;
  fiber: Fiber.Fiber<void, never> | null;
}

interface ActiveTurnTracker {
  readonly runId: string;
  providerTurnId: ProviderTurnId | null;
  finalAssistantText: string;
  lastFailureMessage: string | undefined;
  lastFailureClass: string | undefined;
  broken: boolean;
  readonly deferred: Deferred.Deferred<{
    readonly status: "completed" | "failed" | "cancelled";
    readonly error?: string;
    readonly failureClass?: string;
    readonly broken: boolean;
  }>;
}

interface PersistentMiniOrbSession {
  readonly threadId: ThreadId;
  readonly candidate: ResolvedOrbSubagentCandidate;
  readonly runtimeMode: RuntimeMode;
  readonly maxRuntimeMode: RuntimeMode | undefined;
  readonly providerSessionId: ProviderSessionId;
  readonly mcpProviderSessionId: string;
  readonly sessionScope: Scope.Closeable;
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly createdAt: DateTime.Utc;
  turnCount: number;
  currentTurn: ActiveTurnTracker | null;
}

function shouldAutoAcceptRuntimeRequest(runtimeMode: RuntimeMode, kind: string): boolean {
  // Only auto-accept provider escalations when operating in unrestricted full-access.
  // Under managed "auto", "auto-accept-edits", or "approval-required" ceilings, any pending
  // runtime_request is an explicit escalation that requires human approval and must be declined.
  if (runtimeMode === "full-access") {
    return (
      kind === "command" || kind === "file-change" || kind === "file-read" || kind === "permission"
    );
  }
  return false;
}

export class OrbSubagentService extends Context.Service<
  OrbSubagentService,
  {
    readonly startSubagent: (
      request: OrbSubagentStartRequest,
    ) => Effect.Effect<OrbSubagentStartResult, RealtimeVoiceError>;
    readonly cancelSubagent: (
      request: OrbSubagentCancelRequest,
    ) => Effect.Effect<OrbSubagentCancelResult>;
    readonly getStatus: () => Effect.Effect<OrbSubagentStatusResult>;
    readonly pollEvents: (
      request: OrbSubagentPollRequest,
    ) => Effect.Effect<OrbSubagentPollResponse>;
    readonly respondClientTool: (request: OrbClientToolResponseRequest) => Effect.Effect<void>;
    readonly invokeClientTool: (input: {
      readonly threadId: ThreadId;
      readonly name: string;
      readonly argumentsJson: string;
    }) => Effect.Effect<OrbClientToolCallOutcome>;
    readonly getRunContext: (threadId: ThreadId) => Effect.Effect<{
      readonly projectId?: ProjectId;
      readonly threadId?: ThreadId;
    } | null>;
  }
>()("t3/realtimeVoice/OrbSubagentService") {}

const make = Effect.fn("OrbSubagentService.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const adapterRegistry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

  const orbWorkspaceDir = path.join(config.stateDir, ORB_WORKSPACE_DIR_NAME);
  yield* fs.makeDirectory(orbWorkspaceDir, { recursive: true }).pipe(Effect.ignore);

  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const lifecycleLock = Semaphore.makeUnsafe(1);

  const resolveManagedRuntimeMode = (): {
    readonly runtimeMode: RuntimeMode;
    readonly maxRuntimeMode: RuntimeMode | undefined;
  } => {
    const maxRuntimeMode = Option.isSome(serverSettingsOption)
      ? serverSettingsOption.value.managedPolicy?.limits?.maxRuntimeMode
      : undefined;
    const runtimeMode: RuntimeMode =
      maxRuntimeMode !== undefined && isRuntimeModeAbove("full-access", maxRuntimeMode)
        ? maxRuntimeMode
        : "full-access";
    return { runtimeMode, maxRuntimeMode };
  };

  const stateRef = yield* Ref.make<{
    seq: number;
    events: Array<BufferedOrbEvent>;
    runs: Map<string, ActiveRunEntry>;
    runIdByThreadId: Map<string, string>;
    pendingTools: Map<string, PendingClientToolCall>;
    waiters: Map<string, Set<Deferred.Deferred<void>>>;
    lastActiveClientId: string | null;
    rateLimitedUntilByModel: Map<string, number>;
    persistentSession: PersistentMiniOrbSession | null;
    lastRun: OrbSubagentRunSnapshot | null;
    queuedRequests: Array<OrbSubagentStartRequest>;
  }>({
    seq: 0,
    events: [],
    runs: new Map(),
    runIdByThreadId: new Map(),
    pendingTools: new Map(),
    waiters: new Map(),
    lastActiveClientId: null,
    rateLimitedUntilByModel: new Map(),
    persistentSession: null,
    lastRun: null,
    queuedRequests: [],
  });

  const wakeAllWaiters = Effect.fn("OrbSubagentService.wakeAllWaiters")(function* () {
    const toWake: Array<Deferred.Deferred<void>> = [];
    yield* Ref.update(stateRef, (state) => {
      for (const set of state.waiters.values()) {
        for (const deferred of set) {
          toWake.push(deferred);
        }
        set.clear();
      }
      state.waiters.clear();
      return state;
    });
    for (const deferred of toWake) {
      yield* Deferred.succeed(deferred, undefined).pipe(Effect.ignore);
    }
  });

  const pushEvent = Effect.fn("OrbSubagentService.pushEvent")(function* (
    makeEvent: (seq: number) => OrbSubagentEvent,
    targetClientId?: string,
  ) {
    yield* Ref.update(stateRef, (state) => {
      const nextSeq = state.seq + 1;
      const entry: BufferedOrbEvent =
        targetClientId !== undefined
          ? { event: makeEvent(nextSeq), targetClientId }
          : { event: makeEvent(nextSeq) };
      const nextEvents =
        state.events.length >= MAX_EVENT_BUFFER
          ? [...state.events.slice(-(MAX_EVENT_BUFFER - 1)), entry]
          : [...state.events, entry];
      return {
        ...state,
        seq: nextSeq,
        events: nextEvents,
      };
    });
    yield* wakeAllWaiters();
  });

  const updateRunStatus = Effect.fn("OrbSubagentService.updateRunStatus")(function* (
    runId: string,
    statusText: string,
  ) {
    const trimmed = statusText.trim();
    if (!trimmed) return;
    let changed = false;
    let ownerClientId: string | undefined;
    yield* Ref.update(stateRef, (state) => {
      const entry = state.runs.get(runId);
      if (!entry || entry.snapshot.status !== "running") return state;
      if (entry.snapshot.statusText === trimmed) return state;
      entry.snapshot = { ...entry.snapshot, statusText: trimmed };
      ownerClientId = entry.clientId;
      changed = true;
      return state;
    });
    if (changed) {
      yield* pushEvent(
        (seq) => ({ seq, type: "subagent.status", runId, statusText: trimmed }),
        ownerClientId,
      );
    }
  });

  const finishRun = Effect.fn("OrbSubagentService.finishRun")(function* (
    runId: string,
    outcome: {
      readonly status: "completed" | "failed" | "cancelled";
      readonly summary?: string;
      readonly error?: string;
    },
  ) {
    const finishedAt = yield* Clock.currentTimeMillis;
    let finalSnapshot: OrbSubagentRunSnapshot | null = null;
    let ownerClientId: string | undefined;
    const orphanedTools: Array<PendingClientToolCall> = [];

    yield* Ref.update(stateRef, (state) => {
      const entry = state.runs.get(runId);
      if (!entry) return state;
      ownerClientId = entry.clientId;
      finalSnapshot = {
        ...entry.snapshot,
        status: outcome.status,
        statusText:
          outcome.status === "completed"
            ? "Done"
            : outcome.status === "cancelled"
              ? "Cancelled"
              : "Failed",
        ...(outcome.summary ? { summary: outcome.summary } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        finishedAt,
      };
      state.lastRun = finalSnapshot;
      state.runs.delete(runId);
      state.runIdByThreadId.delete(entry.threadId);
      for (const [reqId, pending] of state.pendingTools) {
        if (pending.runId === runId) {
          orphanedTools.push(pending);
          state.pendingTools.delete(reqId);
        }
      }
      return state;
    });

    for (const pending of orphanedTools) {
      yield* Deferred.succeed(pending.deferred, {
        ok: false,
        outputJson: encodeUnknownJson({ error: "Subagent run ended before tool completed." }),
      }).pipe(Effect.ignore);
    }

    if (finalSnapshot) {
      const snapshot = finalSnapshot;
      yield* pushEvent(
        (seq) => ({ seq, type: "subagent.completed", run: snapshot }),
        ownerClientId,
      );
    }
  });

  const invokeClientTool = Effect.fn("OrbSubagentService.invokeClientTool")(function* (input: {
    readonly threadId: ThreadId;
    readonly name: string;
    readonly argumentsJson: string;
  }) {
    const requestId = yield* random.uuidV4();
    const state = yield* Ref.get(stateRef);
    const mappedRunId = state.runIdByThreadId.get(input.threadId);
    const runEntry = mappedRunId ? state.runs.get(mappedRunId) : undefined;
    const isPersistentMiniOrbThread = isMiniOrbThreadId(input.threadId);
    const runId = runEntry
      ? mappedRunId
      : isPersistentMiniOrbThread
        ? MINI_ORB_THREAD_ID
        : undefined;
    const ownerClientId =
      runEntry?.clientId ?? (isPersistentMiniOrbThread ? state.lastActiveClientId : null);
    if (!runId || !ownerClientId) {
      return {
        ok: false,
        outputJson: encodeUnknownJson({
          error: `No active Orb client session owns '${input.name}'.`,
        }),
      };
    }
    const deferred = yield* Deferred.make<OrbClientToolCallOutcome>();

    yield* Ref.update(stateRef, (cur) => {
      cur.pendingTools.set(requestId, {
        requestId,
        runId,
        clientId: ownerClientId,
        deferred,
      });
      return cur;
    });

    const statusLabel = cleanToolLabel(`orb_${input.name}`);
    yield* updateRunStatus(runId, statusLabel);

    yield* pushEvent(
      (seq) => ({
        seq,
        type: "client_tool.request",
        requestId,
        runId,
        name: input.name,
        argumentsJson: input.argumentsJson,
      }),
      ownerClientId,
    );

    const resultOption = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(CLIENT_TOOL_TIMEOUT),
    );

    yield* Ref.update(stateRef, (cur) => {
      cur.pendingTools.delete(requestId);
      return cur;
    });

    if (Option.isNone(resultOption)) {
      return {
        ok: false,
        outputJson: encodeUnknownJson({
          error: `Timed out waiting for Orb browser client to execute '${input.name}'.`,
        }),
      };
    }
    return resultOption.value;
  });

  const respondClientTool = Effect.fn("OrbSubagentService.respondClientTool")(function* (
    request: OrbClientToolResponseRequest,
  ) {
    let pending: PendingClientToolCall | undefined;
    yield* Ref.update(stateRef, (state) => {
      const candidate = state.pendingTools.get(request.requestId);
      if (candidate && candidate.clientId === request.clientId) {
        pending = candidate;
        state.pendingTools.delete(request.requestId);
      }
      return state;
    });
    if (pending) {
      yield* Deferred.succeed(pending.deferred, {
        ok: request.ok,
        outputJson: request.outputJson,
        ...(request.previewImageDataUrl !== undefined
          ? { previewImageDataUrl: request.previewImageDataUrl }
          : {}),
      }).pipe(Effect.ignore);
    }
  });

  const pollEvents = Effect.fn("OrbSubagentService.pollEvents")(function* (
    request: OrbSubagentPollRequest,
  ) {
    const waitMs = Math.min(MAX_POLL_WAIT_MS, Math.max(0, request.waitMs ?? DEFAULT_POLL_WAIT_MS));
    const afterSeq = request.afterSeq;

    const readAvailable = Effect.gen(function* () {
      const state = yield* Ref.get(stateRef);
      const events =
        afterSeq === undefined
          ? []
          : state.events
              .filter(
                (entry) =>
                  entry.event.seq > afterSeq &&
                  (entry.targetClientId === undefined || entry.targetClientId === request.clientId),
              )
              .map((entry) => entry.event);
      const activeRuns = Array.from(state.runs.values())
        .filter((entry) => entry.clientId === request.clientId)
        .map((entry) => entry.snapshot);
      return {
        latestSeq: state.seq,
        activeRuns,
        events,
      };
    });

    yield* Ref.update(stateRef, (state) => ({
      ...state,
      lastActiveClientId: request.clientId,
    }));

    const immediate = yield* readAvailable;
    if (afterSeq === undefined || immediate.events.length > 0 || waitMs <= 0) {
      return immediate;
    }

    const waiter = yield* Deferred.make<void>();
    yield* Ref.update(stateRef, (state) => {
      let set = state.waiters.get(request.clientId);
      if (!set) {
        set = new Set();
        state.waiters.set(request.clientId, set);
      }
      set.add(waiter);
      return state;
    });

    yield* Deferred.await(waiter).pipe(
      Effect.timeoutOption(Duration.millis(waitMs)),
      Effect.ensuring(
        Ref.update(stateRef, (state) => {
          const set = state.waiters.get(request.clientId);
          if (set) {
            set.delete(waiter);
            if (set.size === 0) {
              state.waiters.delete(request.clientId);
            }
          }
          return state;
        }),
      ),
    );

    return yield* readAvailable;
  });

  const updateRunCandidate = Effect.fn("OrbSubagentService.updateRunCandidate")(function* (
    runId: string,
    candidate: ResolvedOrbSubagentCandidate,
    statusText: string,
  ) {
    let updated: OrbSubagentRunSnapshot | null = null;
    let ownerClientId: string | undefined;
    yield* Ref.update(stateRef, (state) => {
      const entry = state.runs.get(runId);
      if (!entry) return state;
      ownerClientId = entry.clientId;
      updated = {
        ...entry.snapshot,
        instanceId: candidate.selection.instanceId,
        driver: candidate.provider.driver,
        providerName: candidate.providerName,
        model: candidate.selection.model,
        statusText,
      };
      entry.snapshot = updated;
      return state;
    });
    if (updated) {
      const snapshot = updated;
      yield* pushEvent((seq) => ({ seq, type: "subagent.started", run: snapshot }), ownerClientId);
    }
  });

  const closePersistentSession = Effect.fn("OrbSubagentService.closePersistentSession")(
    function* () {
      let existing: PersistentMiniOrbSession | null = null;
      yield* Ref.update(stateRef, (state) => {
        existing = state.persistentSession;
        if (!existing) return state;
        state.runIdByThreadId.delete(existing.threadId);
        return { ...state, persistentSession: null };
      });
      if (!existing) return;
      const session: PersistentMiniOrbSession = existing;
      session.currentTurn = null;
      yield* Scope.close(session.sessionScope, Exit.void).pipe(Effect.ignore);
      yield* mcpSessionRegistry
        .revokeProviderSession(session.mcpProviderSessionId)
        .pipe(Effect.ignore);
      yield* mcpSessions.clear(session.threadId).pipe(Effect.ignore);
    },
  );

  const ensurePersistentSession = Effect.fn("OrbSubagentService.ensurePersistentSession")(
    function* (candidate: ResolvedOrbSubagentCandidate, runId: string) {
      const { runtimeMode, maxRuntimeMode } = resolveManagedRuntimeMode();
      const current = (yield* Ref.get(stateRef)).persistentSession;
      if (
        current &&
        current.candidate.selection.instanceId === candidate.selection.instanceId &&
        current.candidate.selection.model === candidate.selection.model &&
        current.runtimeMode === runtimeMode &&
        current.maxRuntimeMode === maxRuntimeMode
      ) {
        yield* mcpSessionRegistry.touch(current.threadId);
        return current;
      }

      if (current) {
        yield* closePersistentSession();
      }

      yield* fs.makeDirectory(orbWorkspaceDir, { recursive: true }).pipe(Effect.ignore);
      const threadId = ThreadId.make(`orb-mini-orb-${yield* random.uuidV4()}`);
      const credential = yield* mcpSessionRegistry.issue({
        threadId,
        providerInstanceId: candidate.selection.instanceId,
        browserToolsAvailable: false,
        capabilities: new Set(["orb"]),
        subagent: true,
      });
      yield* mcpSessions.set(credential.config);

      const sessionScope = yield* Scope.make();
      const cleanupOnFail = Effect.gen(function* () {
        yield* Scope.close(sessionScope, Exit.void).pipe(Effect.ignore);
        yield* mcpSessionRegistry
          .revokeProviderSession(credential.config.providerSessionId)
          .pipe(Effect.ignore);
        yield* mcpSessions.clear(threadId).pipe(Effect.ignore);
      });

      const session = yield* Effect.gen(function* () {
        const adapter = yield* adapterRegistry.get(candidate.selection.instanceId);
        const nowUtc = yield* DateTime.now;
        const providerSessionId = ProviderSessionId.make(credential.config.providerSessionId);
        const runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy = {
          runtimeMode,
          ...(maxRuntimeMode !== undefined ? { maxRuntimeMode } : {}),
          interactionMode: "default",
          cwd: orbWorkspaceDir,
        };

        yield* updateRunStatus(runId, `Opening ${candidate.providerName}...`);

        const runtime = yield* adapter
          .openSession({
            threadId,
            providerSessionId,
            modelSelection: candidate.selection,
            runtimePolicy,
          })
          .pipe(Effect.provideService(Scope.Scope, sessionScope));

        const providerThread = yield* runtime.ensureThread({
          threadId,
          title: "Mini-Orb",
          modelSelection: candidate.selection,
          runtimePolicy,
          providerSessionId,
        });

        const created: PersistentMiniOrbSession = {
          threadId,
          candidate,
          runtimeMode,
          maxRuntimeMode,
          providerSessionId,
          mcpProviderSessionId: credential.config.providerSessionId,
          sessionScope,
          runtime,
          providerThread,
          createdAt: nowUtc,
          turnCount: 0,
          currentTurn: null,
        };

        // Single long-lived event reader on the persistent session, routing events to whichever turn is active.
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              const turn = created.currentTurn;
              if (!turn) return;
              if (event.type === "turn_item.updated") {
                const item = event.turnItem;
                if (item.type === "assistant_message" && item.text.trim().length > 0) {
                  turn.finalAssistantText = item.text.trim();
                } else if (item.type === "error" && item.failure.message.trim()) {
                  turn.lastFailureMessage = item.failure.message.trim();
                  turn.lastFailureClass = item.failure.class;
                }
                const nextStatus = summarizeTurnItemStatus(item);
                if (nextStatus) {
                  yield* updateRunStatus(turn.runId, nextStatus);
                }
              } else if (event.type === "message.updated") {
                if (event.message.role === "assistant" && event.message.text.trim().length > 0) {
                  turn.finalAssistantText = event.message.text.trim();
                }
              } else if (event.type === "provider_turn.updated") {
                turn.providerTurnId = event.providerTurn.id;
              } else if (event.type === "runtime_request.updated") {
                const req = event.runtimeRequest;
                if (
                  req.status === "pending" &&
                  (req.kind === "command" ||
                    req.kind === "file-change" ||
                    req.kind === "file-read" ||
                    req.kind === "permission")
                ) {
                  const decision = shouldAutoAcceptRuntimeRequest(created.runtimeMode, req.kind)
                    ? "accept"
                    : "decline";
                  yield* runtime
                    .respondToRuntimeRequest({
                      requestId: RuntimeRequestId.make(req.id),
                      decision,
                    })
                    .pipe(Effect.ignore);
                }
              } else if (event.type === "turn.terminal") {
                const broken = event.threadDisposition === "broken";
                turn.broken = broken;
                if (event.status === "completed") {
                  yield* Deferred.succeed(turn.deferred, {
                    status: "completed",
                    broken,
                  }).pipe(Effect.ignore);
                } else if (event.status === "failed") {
                  const message =
                    event.failure.message.trim() ||
                    turn.lastFailureMessage ||
                    turn.finalAssistantText ||
                    "Mini-orb turn failed.";
                  yield* Deferred.succeed(turn.deferred, {
                    status: "failed",
                    error: message,
                    failureClass: event.failure.class,
                    broken,
                  }).pipe(Effect.ignore);
                } else {
                  yield* Deferred.succeed(turn.deferred, {
                    status: "cancelled",
                    broken,
                  }).pipe(Effect.ignore);
                }
              }
            }),
          ),
          Effect.catch((error) => {
            const turn = created.currentTurn;
            if (!turn) return Effect.void;
            return Deferred.succeed(turn.deferred, {
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
              broken: true,
            }).pipe(Effect.ignore);
          }),
          Effect.forkIn(sessionScope),
        );

        return created;
      }).pipe(
        Effect.tapError(() => cleanupOnFail),
        Effect.onInterrupt(() => cleanupOnFail),
      );

      yield* Ref.update(stateRef, (state) => ({
        ...state,
        persistentSession: session,
      }));
      return session;
    },
  );

  const runSingleCodingAgentAttempt = Effect.fn("OrbSubagentService.runSingleCodingAgentAttempt")(
    function* (input: {
      readonly runId: string;
      readonly label: string;
      readonly candidate: ResolvedOrbSubagentCandidate;
      readonly task: string;
      readonly workspaceCwd?: string | null;
      readonly uiContext?: string;
    }) {
      return yield* Effect.gen(function* () {
        const session = yield* ensurePersistentSession(input.candidate, input.runId);

        yield* Ref.update(stateRef, (state) => {
          const entry = state.runs.get(input.runId);
          if (entry) {
            state.runIdByThreadId.delete(entry.threadId);
            entry.threadId = session.threadId;
          }
          state.runIdByThreadId.set(session.threadId, input.runId);
          return state;
        });

        const turnNumber = session.turnCount + 1;
        const turnDone = yield* Deferred.make<{
          readonly status: "completed" | "failed" | "cancelled";
          readonly error?: string;
          readonly failureClass?: string;
          readonly broken: boolean;
        }>();

        const tracker: ActiveTurnTracker = {
          runId: input.runId,
          providerTurnId: null,
          finalAssistantText: "",
          lastFailureMessage: undefined,
          lastFailureClass: undefined,
          broken: false,
          deferred: turnDone,
        };
        session.currentTurn = tracker;

        const nowUtc = yield* DateTime.now;
        const promptText =
          turnNumber === 1
            ? buildOrbSubagentPrompt({
                task: input.task,
                orbWorkspaceDir,
                ...(input.workspaceCwd !== undefined ? { workspaceCwd: input.workspaceCwd } : {}),
                ...(input.uiContext !== undefined ? { uiContext: input.uiContext } : {}),
              })
            : buildOrbFollowUpPrompt({
                task: input.task,
                ...(input.workspaceCwd !== undefined ? { workspaceCwd: input.workspaceCwd } : {}),
                ...(input.uiContext !== undefined ? { uiContext: input.uiContext } : {}),
              });

        const messageId = MessageId.make(yield* random.uuidV4());
        const runIdBranded = RunId.make(input.runId);
        const attemptId = RunAttemptId.make(yield* random.uuidV4());
        const rootNodeId = NodeId.make(yield* random.uuidV4());
        const runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy = {
          runtimeMode: session.runtimeMode,
          ...(session.maxRuntimeMode !== undefined
            ? { maxRuntimeMode: session.maxRuntimeMode }
            : {}),
          interactionMode: "default",
          cwd: orbWorkspaceDir,
        };

        const syntheticAppThread: OrchestrationV2AppThread = {
          id: session.threadId,
          projectId: ProjectId.make("orb-internal"),
          title: TrimmedNonEmptyString.make("Mini-Orb"),
          providerInstanceId: session.candidate.selection.instanceId,
          modelSelection: session.candidate.selection,
          runtimeMode: session.runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: TrimmedNonEmptyString.make(orbWorkspaceDir),
          activeProviderThreadId: session.providerThread.id,
          lineage: {
            parentThreadId: null,
            relationshipToParent: "subagent",
            rootThreadId: session.threadId,
          },
          forkedFrom: null,
          createdAt: session.createdAt,
          updatedAt: nowUtc,
          archivedAt: null,
          deletedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          createdBy: "agent",
          creationSource: "server",
        };

        yield* updateRunStatus(input.runId, "Thinking...");

        yield* session.runtime.startTurn({
          appThread: syntheticAppThread,
          threadId: session.threadId,
          runId: runIdBranded,
          runOrdinal: PositiveInt.make(turnNumber),
          providerTurnOrdinal: PositiveInt.make(turnNumber),
          attemptId,
          rootNodeId,
          providerThread: session.providerThread,
          message: {
            messageId,
            text: promptText,
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            scheduledTaskId: undefined,
            senderThreadId: undefined,
          },
          modelSelection: session.candidate.selection,
          runtimePolicy,
        });

        const outcomeOption = yield* Deferred.await(turnDone).pipe(
          Effect.timeoutOption(SUBAGENT_MAX_RUNTIME),
          Effect.ensuring(
            Effect.sync(() => {
              if (session.currentTurn === tracker) {
                session.currentTurn = null;
              }
            }),
          ),
        );

        if (Option.isNone(outcomeOption)) {
          yield* closePersistentSession();
          return {
            status: "failed" as const,
            error: "Mini-orb timed out.",
            retryableQuota: false,
          };
        }

        const outcome = outcomeOption.value;
        if (outcome.status === "completed") {
          session.turnCount = turnNumber;
        }
        const effectiveError = outcome.error ?? tracker.lastFailureMessage;
        const effectiveClass = outcome.failureClass ?? tracker.lastFailureClass;
        const retryableQuota =
          outcome.status === "failed" &&
          isRetryableQuotaOrRateLimitFailure(effectiveError, effectiveClass);

        if (outcome.broken || retryableQuota) {
          yield* closePersistentSession();
        }

        return {
          status: outcome.status,
          ...(outcome.status === "completed" && tracker.finalAssistantText
            ? { summary: tracker.finalAssistantText.slice(0, 4000) }
            : {}),
          ...(effectiveError ? { error: effectiveError.slice(0, 800) } : {}),
          retryableQuota,
        };
      }).pipe(
        Effect.catch((error) =>
          closePersistentSession().pipe(
            Effect.as({
              status: "failed" as const,
              error: (error instanceof Error ? error.message : String(error)).slice(0, 800),
              retryableQuota: isRetryableQuotaOrRateLimitFailure(
                error instanceof Error ? error.message : String(error),
              ),
            }),
          ),
        ),
      );
    },
  );

  const launchNextQueuedRequestUnlocked = Effect.fn(
    "OrbSubagentService.launchNextQueuedRequestUnlocked",
  )(function* () {
    while (true) {
      let nextReq: OrbSubagentStartRequest | undefined;
      yield* Ref.update(stateRef, (state) => {
        if (state.runs.size > 0 || state.queuedRequests.length === 0) return state;
        const [head, ...rest] = state.queuedRequests;
        nextReq = head;
        return { ...state, queuedRequests: rest };
      });
      if (!nextReq) return;
      const startAttempt = yield* startSubagentUnlocked(nextReq).pipe(Effect.result);
      if (startAttempt._tag === "Success") {
        return;
      }
      const failedAt = yield* Clock.currentTimeMillis;
      const failedRunId = yield* random.uuidV4();
      const label =
        nextReq.label?.trim() ||
        nextReq.task.trim().replace(/\s+/g, " ").slice(0, 56) ||
        "Mini-Orb";
      const failedSnapshot: OrbSubagentRunSnapshot = {
        runId: failedRunId,
        label,
        instanceId: nextReq.modelSelection?.instanceId ?? "unavailable",
        driver: "unknown",
        providerName: nextReq.modelSelection?.instanceId ?? "Unavailable",
        model: nextReq.modelSelection?.model ?? "unavailable",
        status: "failed",
        statusText: "Failed",
        error: startAttempt.failure.message,
        startedAt: failedAt,
        finishedAt: failedAt,
      };
      yield* Ref.update(stateRef, (state) => ({ ...state, lastRun: failedSnapshot }));
      yield* pushEvent(
        (seq) => ({ seq, type: "subagent.completed", run: failedSnapshot }),
        nextReq.clientId,
      );
    }
  });

  const launchNextQueuedRequest = Effect.fn("OrbSubagentService.launchNextQueuedRequest")(
    function* () {
      yield* lifecycleLock.withPermits(1)(launchNextQueuedRequestUnlocked());
    },
  );

  const runCodingAgentSubagent = Effect.fn("OrbSubagentService.runCodingAgentSubagent")(
    function* (input: {
      readonly runId: string;
      readonly label: string;
      readonly candidates: ReadonlyArray<ResolvedOrbSubagentCandidate>;
      readonly task: string;
      readonly workspaceCwd?: string | null;
      readonly uiContext?: string;
    }) {
      yield* fs.makeDirectory(orbWorkspaceDir, { recursive: true }).pipe(Effect.ignore);

      return yield* Effect.gen(function* () {
        const attempts = input.candidates.slice(0, 3);
        let lastResult: {
          readonly status: "completed" | "failed" | "cancelled";
          readonly summary?: string;
          readonly error?: string;
          readonly retryableQuota: boolean;
        } = {
          status: "failed",
          error: "No coding-agent harness available.",
          retryableQuota: false,
        };

        for (let i = 0; i < attempts.length; i += 1) {
          const candidate = attempts[i]!;
          if (i > 0) {
            yield* updateRunCandidate(
              input.runId,
              candidate,
              `Switching to ${candidate.providerName} (${candidate.selection.model})...`,
            );
          }

          lastResult = yield* runSingleCodingAgentAttempt({
            runId: input.runId,
            label: input.label,
            candidate,
            task: input.task,
            ...(input.workspaceCwd !== undefined ? { workspaceCwd: input.workspaceCwd } : {}),
            ...(input.uiContext !== undefined ? { uiContext: input.uiContext } : {}),
          });

          if (lastResult.status !== "failed") {
            break;
          }

          yield* Effect.logWarning("orbSubagent.attemptFailed", {
            runId: input.runId,
            provider: candidate.providerName,
            model: candidate.selection.model,
            retryableQuota: lastResult.retryableQuota,
            attempt: i + 1,
            totalAttempts: attempts.length,
            error: lastResult.error,
          });

          if (lastResult.retryableQuota) {
            const nowMs = yield* Clock.currentTimeMillis;
            yield* Ref.update(stateRef, (state) => {
              state.rateLimitedUntilByModel.set(
                candidateCooldownKey(candidate),
                nowMs + RATE_LIMIT_COOLDOWN_MS,
              );
              return state;
            });
          }

          if (!lastResult.retryableQuota || i + 1 >= attempts.length) {
            break;
          }
        }

        yield* finishRun(input.runId, {
          status: lastResult.status,
          ...(lastResult.summary ? { summary: lastResult.summary } : {}),
          ...(lastResult.error ? { error: lastResult.error } : {}),
        });
        if (lastResult.status !== "cancelled") {
          yield* launchNextQueuedRequest();
        }
      }).pipe(
        Effect.onInterrupt(() =>
          finishRun(input.runId, {
            status: "cancelled",
          }),
        ),
      );
    },
  );

  const cancelSubagentUnlocked = Effect.fn("OrbSubagentService.cancelSubagentUnlocked")(function* (
    request: OrbSubagentCancelRequest,
    options?: { readonly launchQueuedAfterCancel?: boolean },
  ) {
    const state = yield* Ref.get(stateRef);
    const targets: Array<ActiveRunEntry> = request.runId
      ? state.runs.has(request.runId)
        ? [state.runs.get(request.runId)!]
        : []
      : Array.from(state.runs.values());

    if (!request.runId || request.reset) {
      yield* Ref.update(stateRef, (s) => ({ ...s, queuedRequests: [] }));
    }

    const session = state.persistentSession;
    if (session?.currentTurn?.providerTurnId && targets.length > 0) {
      yield* session.runtime
        .interruptTurn({
          providerThread: session.providerThread,
          providerTurnId: session.currentTurn.providerTurnId,
        })
        .pipe(Effect.ignore);
    }

    const cancelledRunIds: Array<string> = [];
    for (const entry of targets) {
      cancelledRunIds.push(entry.snapshot.runId);
      if (entry.fiber) {
        yield* Fiber.interrupt(entry.fiber).pipe(Effect.ignore);
      } else {
        yield* finishRun(entry.snapshot.runId, { status: "cancelled" });
      }
    }

    // Close the persistent provider session whenever a live turn was interrupted or reset
    // was requested, so late events or busy provider state cannot bleed into the next turn.
    if (request.reset || cancelledRunIds.length > 0) {
      yield* closePersistentSession();
    }

    if (request.reset) {
      yield* Ref.update(stateRef, (s) => ({ ...s, lastRun: null, queuedRequests: [] }));
    } else if (
      request.runId &&
      cancelledRunIds.length > 0 &&
      options?.launchQueuedAfterCancel !== false
    ) {
      yield* launchNextQueuedRequestUnlocked();
    }

    return {
      cancelledRunIds,
      ...(request.reset ? { reset: true } : {}),
    };
  });

  const cancelSubagent = Effect.fn("OrbSubagentService.cancelSubagent")(function* (
    request: OrbSubagentCancelRequest,
  ) {
    return yield* lifecycleLock.withPermits(1)(cancelSubagentUnlocked(request));
  });

  const startSubagentUnlocked: (
    request: OrbSubagentStartRequest,
  ) => Effect.Effect<OrbSubagentStartResult, RealtimeVoiceError> = Effect.fn(
    "OrbSubagentService.startSubagentUnlocked",
  )(function* (request: OrbSubagentStartRequest) {
    const existingState = yield* Ref.get(stateRef);
    const activeEntry = existingState.runs.values().next().value as ActiveRunEntry | undefined;
    if (activeEntry) {
      if (request.interrupt) {
        yield* cancelSubagentUnlocked({ reset: false }, { launchQueuedAfterCancel: false });
      } else {
        yield* Ref.update(stateRef, (s) => ({
          ...s,
          queuedRequests: [...s.queuedRequests, request],
        }));
        return { run: activeEntry.snapshot, queued: true };
      }
    }

    const providers = yield* providerRegistry.getProviders;
    const allCandidates = resolveOrbSubagentCandidates(providers, request.modelSelection);
    const nowMs = yield* Clock.currentTimeMillis;
    const currentState = yield* Ref.get(stateRef);
    const freshCandidates =
      request.modelSelection == null
        ? allCandidates.filter(
            (candidate) =>
              (currentState.rateLimitedUntilByModel.get(candidateCooldownKey(candidate)) ?? 0) <=
              nowMs,
          )
        : allCandidates;
    const candidates = freshCandidates.length > 0 ? freshCandidates : allCandidates;
    const resolved = candidates[0];
    if (!resolved) {
      return yield* new RealtimeVoiceError({ reason: "unavailable" });
    }

    const warmSession = currentState.persistentSession;
    const reusingWarm =
      warmSession !== null &&
      warmSession.candidate.selection.instanceId === resolved.selection.instanceId &&
      warmSession.candidate.selection.model === resolved.selection.model;

    const runId = yield* random.uuidV4();
    const threadId = reusingWarm ? warmSession.threadId : ThreadId.make(`orb-mini-orb-${runId}`);
    const startedAt = yield* Clock.currentTimeMillis;
    const label =
      request.label?.trim() || request.task.trim().replace(/\s+/g, " ").slice(0, 56) || "Mini-Orb";

    const snapshot: OrbSubagentRunSnapshot = {
      runId,
      label,
      instanceId: resolved.selection.instanceId,
      driver: resolved.provider.driver,
      providerName: resolved.providerName,
      model: resolved.selection.model,
      status: "running",
      statusText: reusingWarm ? "Thinking..." : `Starting ${resolved.providerName}...`,
      startedAt,
    };

    const entry: ActiveRunEntry = {
      snapshot,
      clientId: request.clientId,
      ...(request.projectId ? { sourceProjectId: request.projectId } : {}),
      ...(request.threadId ? { sourceThreadId: request.threadId } : {}),
      threadId,
      fiber: null,
    };

    yield* Ref.update(stateRef, (state) => {
      state.runs.set(runId, entry);
      state.runIdByThreadId.set(threadId, runId);
      return { ...state, lastActiveClientId: request.clientId };
    });

    yield* pushEvent((seq) => ({ seq, type: "subagent.started", run: snapshot }), request.clientId);

    const fiber = runFork(
      runCodingAgentSubagent({
        runId,
        label,
        candidates,
        task: request.task,
        ...(request.workspaceCwd !== undefined ? { workspaceCwd: request.workspaceCwd } : {}),
        ...(request.uiContext !== undefined ? { uiContext: request.uiContext } : {}),
      }),
    );
    entry.fiber = fiber;

    return { run: snapshot, queued: false };
  });

  const startSubagent: (
    request: OrbSubagentStartRequest,
  ) => Effect.Effect<OrbSubagentStartResult, RealtimeVoiceError> = Effect.fn(
    "OrbSubagentService.startSubagent",
  )(function* (request: OrbSubagentStartRequest) {
    return yield* lifecycleLock.withPermits(1)(startSubagentUnlocked(request));
  });

  const getStatus = Effect.fn("OrbSubagentService.getStatus")(function* () {
    const state = yield* Ref.get(stateRef);
    const activeEntry = state.runs.values().next().value as ActiveRunEntry | undefined;
    const activeRun = activeEntry?.snapshot ?? null;
    const session = state.persistentSession;
    return {
      state: activeRun ? ("running" as const) : ("idle" as const),
      activeRun,
      lastRun: state.lastRun,
      turnCount: session?.turnCount ?? 0,
      queuedCount: state.queuedRequests.length,
      providerName:
        activeRun?.providerName ??
        session?.candidate.providerName ??
        state.lastRun?.providerName ??
        null,
      model: activeRun?.model ?? session?.candidate.selection.model ?? state.lastRun?.model ?? null,
    };
  });

  const getRunContext = Effect.fn("OrbSubagentService.getRunContext")(function* (
    threadId: ThreadId,
  ) {
    const state = yield* Ref.get(stateRef);
    const runId = state.runIdByThreadId.get(threadId);
    const entry = runId ? state.runs.get(runId) : undefined;
    if (!entry) return null;
    return {
      ...(entry.sourceProjectId ? { projectId: entry.sourceProjectId } : {}),
      ...(entry.sourceThreadId ? { threadId: entry.sourceThreadId } : {}),
    };
  });

  yield* Effect.addFinalizer(() =>
    cancelSubagent({ reset: true }).pipe(Effect.asVoid, Effect.ignore),
  );

  return OrbSubagentService.of({
    startSubagent,
    cancelSubagent,
    getStatus,
    pollEvents,
    respondClientTool,
    invokeClientTool,
    getRunContext,
  });
});

export const layer = Layer.effect(OrbSubagentService, make());
