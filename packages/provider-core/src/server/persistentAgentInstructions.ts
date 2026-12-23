import type { ThreadId } from "@t3tools/contracts/baseSchemas";

export interface PersistentAgentContextEntry {
  readonly threadId: ThreadId;
  readonly name: string;
  readonly description: string;
  readonly projectTitle: string;
  readonly workspaceRoot: string;
}

const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const PERSISTENT_AGENTS_MAX_ROSTER_AGENTS = 40;
const PERSISTENT_AGENTS_MAX_ROSTER_BYTES = 12_000;
const textEncoder = new TextEncoder();

function sanitizeSingleLine(value: string, maxChars: number): string {
  const cleaned = value
    .replaceAll(LINE_BREAKING, " ")
    .replaceAll("<", "‹")
    .replaceAll(">", "›")
    .replaceAll(/\s+/g, " ")
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : cleaned;
}

function sanitizeInlineCode(value: string, maxChars: number): string {
  return sanitizeSingleLine(value.replaceAll("`", "'"), maxChars);
}

function formatAgentBullet(agent: PersistentAgentContextEntry): string {
  const name = sanitizeSingleLine(agent.name, 80);
  const threadId = sanitizeInlineCode(agent.threadId, 240);
  const description = sanitizeSingleLine(agent.description, 1_000);
  const projectTitle = sanitizeSingleLine(agent.projectTitle, 120);
  const workspaceRoot = sanitizeSingleLine(agent.workspaceRoot, 240);
  const projectPart = workspaceRoot ? `${projectTitle} (${workspaceRoot})` : projectTitle;
  return `- **${name}** (threadId: \`${threadId}\`, project: ${projectPart}): ${description}`;
}

function formatBoundedAgentList(agents: ReadonlyArray<PersistentAgentContextEntry>): string {
  const lines: Array<string> = [];
  let bytes = 0;
  let omitted = 0;
  for (const agent of agents) {
    if (lines.length >= PERSISTENT_AGENTS_MAX_ROSTER_AGENTS) {
      omitted += 1;
      continue;
    }
    const line = formatAgentBullet(agent);
    const lineBytes = textEncoder.encode(line).length + 1;
    if (lines.length > 0 && bytes + lineBytes > PERSISTENT_AGENTS_MAX_ROSTER_BYTES) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    bytes += lineBytes;
  }
  if (omitted > 0) {
    lines.push(
      `- (${omitted} additional persistent ${omitted === 1 ? "agent" : "agents"} omitted; use \`t3_thread_list\` to inspect all persistent agents.)`,
    );
  }
  return lines.join("\n");
}

function sortAgents(
  agents: ReadonlyArray<PersistentAgentContextEntry>,
): Array<PersistentAgentContextEntry> {
  return [...agents].sort(
    (left, right) =>
      left.name.localeCompare(right.name, undefined, { sensitivity: "base" }) ||
      left.threadId.localeCompare(right.threadId),
  );
}

/**
 * Formats persistent-identity agent threads for one-time injection at the start of a fresh native
 * thread, analogous to workspace skills. Returns empty when no persistent agents apply.
 */
export function buildPersistentAgentStartupContext(input: {
  readonly currentThreadId: ThreadId;
  readonly agents: ReadonlyArray<PersistentAgentContextEntry>;
}): string {
  if (input.agents.length === 0) return "";

  const sorted = sortAgents(input.agents);
  const sections: Array<string> = [];
  const self = sorted.find((agent) => agent.threadId === input.currentThreadId);
  if (self !== undefined) {
    const name = sanitizeSingleLine(self.name, 80);
    const description = sanitizeSingleLine(self.description, 1_000);
    const projectTitle = sanitizeSingleLine(self.projectTitle, 120);
    sections.push(
      [
        "<your_persistent_identity>",
        `You are the persistent agent **${name}** (project: ${projectTitle}).`,
        `Description: ${description}`,
        "Other threads across all projects see your name and description and may contact you via `t3_thread_send`.",
        "</your_persistent_identity>",
      ].join("\n"),
    );
  }

  const others = sorted.filter((agent) => agent.threadId !== input.currentThreadId);
  if (others.length > 0) {
    const intro =
      "These persistent agent threads are available across projects in this T3 Code environment. Each keeps ongoing context for its domain. When a task or issue falls under one of these agents' responsibilities, contact it using `t3_thread_send` with its `threadId` (or inspect it with `t3_thread_read`).";
    sections.push(
      `<persistent_agents>\n${intro}\n\n${formatBoundedAgentList(others)}\n</persistent_agents>`,
    );
  }

  return sections.join("\n\n");
}

/**
 * Formats a concise incremental update queued via `on_next_turn` for already-started threads when
 * a persistent agent is added, updated, cleared, archived, or deleted.
 */
export function buildPersistentAgentUpdateMessage(
  input:
    | { readonly kind: "upsert"; readonly agent: PersistentAgentContextEntry }
    | { readonly kind: "removed"; readonly threadId: ThreadId; readonly name?: string },
): string {
  if (input.kind === "upsert") {
    return [
      "<persistent_agents_update>",
      "Persistent agent available (created or updated):",
      formatAgentBullet(input.agent),
      "Contact it with `t3_thread_send` using its `threadId` (or inspect with `t3_thread_read`).",
      "</persistent_agents_update>",
    ].join("\n");
  }

  const threadId = sanitizeInlineCode(input.threadId, 240);
  const cleanName = input.name === undefined ? "" : sanitizeSingleLine(input.name, 80);
  const label =
    cleanName.length > 0
      ? `**${cleanName}** (threadId: \`${threadId}\`)`
      : `(threadId: \`${threadId}\`)`;
  return [
    "<persistent_agents_update>",
    `Persistent agent no longer active: ${label}. Do not route new requests to it as a persistent agent.`,
    "</persistent_agents_update>",
  ].join("\n");
}

/** Formats a self-update for an existing native session whose own persistent identity changed. */
export function buildPersistentAgentSelfUpdateMessage(
  input:
    | { readonly kind: "upsert"; readonly agent: PersistentAgentContextEntry }
    | { readonly kind: "cleared"; readonly previousName?: string },
): string {
  if (input.kind === "upsert") {
    const name = sanitizeSingleLine(input.agent.name, 80);
    const description = sanitizeSingleLine(input.agent.description, 1_000);
    const projectTitle = sanitizeSingleLine(input.agent.projectTitle, 120);
    return [
      "<your_persistent_identity_update>",
      `Your persistent agent identity is now **${name}** (project: ${projectTitle}).`,
      `Description: ${description}`,
      "Other threads across all projects see this name and description and may contact you via `t3_thread_send`.",
      "</your_persistent_identity_update>",
    ].join("\n");
  }

  const cleanName =
    input.previousName === undefined ? "" : sanitizeSingleLine(input.previousName, 80);
  const detail =
    cleanName.length > 0
      ? `Your persistent agent identity (**${cleanName}**) has been cleared.`
      : "Your persistent agent identity has been cleared.";
  return [
    "<your_persistent_identity_update>",
    `${detail} You are now a regular thread and are no longer listed in other threads' persistent agent roster.`,
    "</your_persistent_identity_update>",
  ].join("\n");
}

/** Formats a full roster refresh for an existing thread reactivated after being archived. */
export function buildPersistentAgentReconcileMessage(input: {
  readonly currentThreadId: ThreadId;
  readonly agents: ReadonlyArray<PersistentAgentContextEntry>;
}): string {
  const sorted = sortAgents(input.agents);
  const others = sorted.filter((agent) => agent.threadId !== input.currentThreadId);
  if (others.length === 0) {
    return [
      "<persistent_agents_update>",
      "Persistent agent roster refreshed (replaces any earlier list): no other persistent agents are currently active.",
      "</persistent_agents_update>",
    ].join("\n");
  }
  return [
    "<persistent_agents_update>",
    "Persistent agent roster refreshed (replaces any earlier list):",
    formatBoundedAgentList(others),
    "Contact any listed agent with `t3_thread_send` using its `threadId` (or inspect with `t3_thread_read`).",
    "</persistent_agents_update>",
  ].join("\n");
}
