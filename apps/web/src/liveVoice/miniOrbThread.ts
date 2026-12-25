/* oxlint-disable t3code/no-untranslated-copy -- model-facing Mini-Orb prompts and status labels */
import { DEFAULT_MODEL_BY_PROVIDER, PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { MINI_ORB_THREAD_ID, type OrbSubagentRunSnapshot } from "@t3tools/contracts/realtimeVoice";
import { type ServerProvider, isProviderAvailable } from "@t3tools/contracts/server";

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
  if (driverDefault && (models.length === 0 || models.some((m) => m.slug === driverDefault))) {
    return driverDefault;
  }
  const nonLite = models.find((m) => !/haiku|mini|nano|flash-lite|spark/i.test(m.slug));
  if (nonLite) return nonLite.slug;
  return models[0]?.slug ?? driverDefault ?? "default";
}

export interface ResolvedMiniOrbModel {
  readonly selection: ModelSelection;
  readonly driver: string;
  readonly providerName: string;
}

export function resolveMiniOrbModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  preferred: ModelSelection | null | undefined,
): ResolvedMiniOrbModel | null {
  const available = providers.filter(
    (p) => p.enabled && isProviderAvailable(p) && p.driver !== "replay",
  );
  if (available.length === 0) return null;

  const toResolved = (
    provider: ServerProvider,
    selection: ModelSelection,
  ): ResolvedMiniOrbModel => ({
    selection,
    driver: provider.driver,
    providerName:
      provider.displayName ||
      PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(provider.driver)] ||
      provider.driver,
  });

  if (preferred) {
    const matched = available.find((p) => p.instanceId === preferred.instanceId);
    if (matched) {
      return toResolved(matched, preferred);
    }
  }

  for (const driver of PROVIDER_FALLBACK_ORDER) {
    const matched = available.find((p) => p.driver === driver);
    if (matched) {
      return toResolved(matched, {
        instanceId: matched.instanceId,
        model: pickReasonableModelForProvider(matched),
      });
    }
  }

  const first = available[0];
  if (!first) return null;
  return toResolved(first, {
    instanceId: first.instanceId,
    model: pickReasonableModelForProvider(first),
  });
}

export function buildMiniOrbMessageText(input: {
  readonly message: string;
  readonly isInitial: boolean;
  readonly uiContext?: string | undefined;
  readonly activeProjectId?: string | null | undefined;
  readonly activeThreadId?: string | null | undefined;
  readonly workspaceCwd?: string | null | undefined;
}): string {
  const sections: Array<string> = [];
  if (input.isInitial) {
    sections.push(
      [
        "You are Mini-Orb, Orb's single persistent hidden thinking & creative coding-agent thread.",
        "You stay alive permanently across turns and remember everything from earlier messages.",
        "Guidelines:",
        "- Whenever asked to show something visually (written summary, notes, table, checklist, diagram, HTML/SVG card), call `orb_show_visual` if available so it appears directly on screen.",
        "- Use `orb_*` MCP tools when available (`orb_show_visual`, `orb_draw_on_screen`, `orb_preview_drawing`, `orb_express_orb`, `orb_whistle_orb`, `orb_get_ui_context`, `orb_point_to_element`) and normal T3 workspace tools (`orb_brief_threads` for where every thread stands, `t3_thread_list`, `t3_thread_read`, `t3_thread_send`, `t3_project_list`, file/shell tools) to inspect or work across the workspace.",
        "- Keep your final reply concise (1-3 clear sentences) so Orb can relay the result cleanly by voice.",
      ].join("\n"),
    );
  }

  const contextLines: Array<string> = [];
  if (input.workspaceCwd) contextLines.push(`Active workspace directory: ${input.workspaceCwd}`);
  if (input.activeProjectId) contextLines.push(`Active projectId: ${input.activeProjectId}`);
  if (input.activeThreadId) contextLines.push(`Active threadId: ${input.activeThreadId}`);
  if (input.uiContext?.trim()) {
    contextLines.push(`Current UI snapshot:\n${input.uiContext.trim().slice(0, 4000)}`);
  }
  if (contextLines.length > 0) {
    sections.push(`[Workspace context]\n${contextLines.join("\n")}`);
  }
  sections.push(input.message.trim());
  return sections.join("\n\n");
}

function isMiniOrbRunActive(run: OrchestrationV2Run): boolean {
  return (
    run.status === "preparing" ||
    run.status === "queued" ||
    run.status === "starting" ||
    run.status === "running" ||
    run.status === "waiting"
  );
}

const TOOL_STATUS_LABELS: Readonly<Record<string, string>> = {
  orb_show_visual: "Building visual card…",
  orb_dismiss_visual: "Closing visual card…",
  orb_draw_on_screen: "Drawing on screen…",
  orb_preview_drawing: "Checking drawing…",
  orb_clear_drawings: "Clearing drawings…",
  orb_express_orb: "Animating Orb…",
  orb_preview_orb_expression: "Previewing animation…",
  orb_whistle_orb: "Playing synth…",
  orb_get_ui_context: "Inspecting screen…",
  orb_point_to_element: "Pointing on screen…",
  orb_move_orb: "Moving Orb…",
  orb_interact_ui: "Interacting with UI…",
  orb_navigate_ui: "Navigating UI…",
  orb_scroll_ui: "Scrolling view…",
  orb_list_projects: "Listing projects…",
  orb_list_threads: "Listing threads…",
  orb_brief_threads: "Checking threads…",
  orb_read_thread: "Reading thread…",
  orb_search_orb_history: "Searching Orb history…",
  orb_file_system_issue: "Filing system issue…",
  orb_list_system_issues: "Listing system issues…",
  orb_d7_list_workstreams: "Listing workstreams…",
  orb_d7_create_workstream: "Creating workstream…",
  orb_d7_get_workstream: "Reading workstream…",
  orb_d7_update_workstream: "Updating workstream…",
  orb_d7_add_workstream_item: "Adding workstream item…",
  orb_d7_link_workstream_thread: "Linking thread to workstream…",
  orb_d7_suggest_task: "Suggesting task…",
  orb_d7_schedule_rollout: "Scheduling rollout…",
  orb_d7_list_tasks: "Listing team tasks…",
};

function labelForTurnItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "dynamic_tool": {
      const name = (item.toolName ?? "").trim();
      return TOOL_STATUS_LABELS[name] ?? (name ? `Running ${name}…` : "Running tool…");
    }
    case "command_execution":
      return "Running command…";
    case "file_change":
      return "Editing files…";
    case "web_search":
      return "Searching the web…";
    case "reasoning":
      return "Thinking…";
    case "assistant_message":
      return item.status === "completed" ? null : "Writing response…";
    default:
      return null;
  }
}

function extractLatestAssistantReplyForRun(
  projection: OrchestrationV2ThreadProjection,
  runId: string,
): string {
  const runItems = projection.turnItems.filter(
    (item) =>
      item.runId === runId && item.type === "assistant_message" && item.text.trim().length > 0,
  );
  const lastItem = runItems.at(-1);
  if (lastItem && lastItem.type === "assistant_message") {
    return lastItem.text.trim();
  }
  const runMessages = projection.messages.filter(
    (msg) => msg.runId === runId && msg.role === "assistant" && msg.text.trim().length > 0,
  );
  return runMessages.at(-1)?.text.trim() ?? "";
}

function extractRunFailureMessage(
  projection: OrchestrationV2ThreadProjection,
  runId: string,
): string | null {
  for (let i = projection.turnItems.length - 1; i >= 0; i -= 1) {
    const item = projection.turnItems[i];
    if (item && item.runId === runId && item.type === "error" && item.failure.message.trim()) {
      return item.failure.message.trim();
    }
  }
  return null;
}

export function deriveMiniOrbRunSnapshot(
  projection: OrchestrationV2ThreadProjection,
  fallbackLabel: string,
  providers: ReadonlyArray<ServerProvider>,
): {
  readonly activeRun: OrchestrationV2Run | null;
  readonly latestRun: OrchestrationV2Run | null;
  readonly snapshot: OrbSubagentRunSnapshot | null;
} {
  const sortedRuns = [...projection.runs].toSorted((a, b) => a.ordinal - b.ordinal);
  const activeRun = sortedRuns.findLast(isMiniOrbRunActive) ?? null;
  const latestRun = sortedRuns.at(-1) ?? null;
  const targetRun = activeRun ?? latestRun;
  if (!targetRun) {
    return { activeRun: null, latestRun: null, snapshot: null };
  }

  const instanceId = targetRun.modelSelection.instanceId;
  const provider = providers.find((p) => p.instanceId === instanceId);
  const driver = provider?.driver ?? "agent";
  const providerName =
    provider?.displayName ||
    (provider
      ? PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(provider.driver)] || provider.driver
      : instanceId);

  let statusText = fallbackLabel || "Working…";
  if (activeRun) {
    const activeItems = projection.turnItems.filter((item) => item.runId === activeRun.id);
    for (let i = activeItems.length - 1; i >= 0; i -= 1) {
      const label = labelForTurnItem(activeItems[i]!);
      if (label) {
        statusText = label;
        break;
      }
    }
  } else {
    statusText =
      targetRun.status === "completed"
        ? "Done"
        : targetRun.status === "interrupted" || targetRun.status === "cancelled"
          ? "Stopped"
          : "Failed";
  }

  const status: OrbSubagentRunSnapshot["status"] = activeRun
    ? "running"
    : targetRun.status === "completed"
      ? "completed"
      : targetRun.status === "interrupted" || targetRun.status === "cancelled"
        ? "cancelled"
        : "failed";

  const summary = extractLatestAssistantReplyForRun(projection, targetRun.id);
  const failureMessage =
    status === "failed" ? extractRunFailureMessage(projection, targetRun.id) : null;

  return {
    activeRun,
    latestRun,
    snapshot: {
      runId: targetRun.id,
      label: fallbackLabel || "Mini-Orb",
      instanceId,
      driver,
      providerName,
      model: targetRun.modelSelection.model,
      status,
      statusText,
      ...(summary ? { summary } : {}),
      ...(failureMessage ? { error: failureMessage } : {}),
      startedAt: targetRun.requestedAt.epochMilliseconds,
      ...(targetRun.completedAt ? { finishedAt: targetRun.completedAt.epochMilliseconds } : {}),
    },
  };
}

export function summarizeMiniOrbForReadTool(
  projection: OrchestrationV2ThreadProjection,
  limit = 6,
): {
  readonly exists: true;
  readonly threadId: string;
  readonly status: "running" | "idle";
  readonly latestRunStatus: string | null;
  readonly turnCount: number;
  readonly messages: ReadonlyArray<{
    readonly role: "user" | "assistant" | "system";
    readonly text: string;
    readonly createdAt: string;
  }>;
} {
  const clampedLimit = Math.max(1, Math.min(20, Math.floor(limit)));
  const sortedRuns = [...projection.runs].toSorted((a, b) => a.ordinal - b.ordinal);
  const activeRun = sortedRuns.findLast(isMiniOrbRunActive) ?? null;
  const latestRun = sortedRuns.at(-1) ?? null;

  const recentMessages = projection.messages
    .filter((msg) => msg.text.trim().length > 0)
    .slice(-clampedLimit)
    .map((msg) => ({
      role: msg.role,
      text: msg.text.trim().slice(0, 4000),
      createdAt: new Date(msg.createdAt.epochMilliseconds).toISOString(),
    }));

  // Fallback to assistant turn items if message projection hasn't materialized the latest assistant text yet.
  if (latestRun) {
    const latestAssistantText = extractLatestAssistantReplyForRun(projection, latestRun.id);
    if (
      latestAssistantText &&
      !recentMessages.some((m) => m.role === "assistant" && m.text === latestAssistantText)
    ) {
      recentMessages.push({
        role: "assistant",
        text: latestAssistantText.slice(0, 4000),
        createdAt: new Date(
          (latestRun.completedAt ?? latestRun.requestedAt).epochMilliseconds,
        ).toISOString(),
      });
    }
  }

  return {
    exists: true,
    threadId: MINI_ORB_THREAD_ID,
    status: activeRun ? "running" : "idle",
    latestRunStatus: latestRun?.status ?? null,
    turnCount: sortedRuns.length,
    messages: recentMessages.slice(-clampedLimit),
  };
}
