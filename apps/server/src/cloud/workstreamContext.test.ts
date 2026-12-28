import { describe, expect, it } from "vite-plus/test";

import { buildWorkstreamContext } from "./workstreamContext.ts";

const sibling = { threadId: "api", title: "API", branch: "api", status: "working" };
const task = { id: "wsi_1", title: "Add tests", status: "todo", claimedBy: null };
const workstream = {
  workstreamId: "ws_1",
  title: "Login",
  goal: "Ship the new login.",
  notes: [],
  threads: [sibling],
  openTasks: [task],
};
const build = (overrides: object = {}, withRoster = true) =>
  buildWorkstreamContext({ workstreams: [{ ...workstream, ...overrides }] }, { withRoster });

describe("buildWorkstreamContext", () => {
  it("tells a thread the goal, the other threads, and the open tasks without any notes", () => {
    const { guidance, roster } = build();
    expect(guidance.text).toContain("Goal: Ship the new login.");
    expect(roster.text).toContain("- API (thread api, branch api, working)");
    expect(roster.text).toContain("- Add tests (task wsi_1, todo)");
    expect(JSON.stringify(build({}, false))).not.toContain("API");
  });

  it("repeats the roster only for changes that matter to other threads", () => {
    const before = build();
    const withThread = (change: object) => build({ threads: [{ ...sibling, ...change }] });
    for (const quiet of [{ status: "idle" }, { status: "needs-user" }, { title: "API v2" }]) {
      expect(withThread(quiet).roster.fingerprint).toBe(before.roster.fingerprint);
    }
    for (const change of [{ status: "settled" }, { branch: "api-2" }, { threadId: "web" }]) {
      expect(withThread(change).roster.fingerprint).not.toBe(before.roster.fingerprint);
    }
    const claimed = build({ openTasks: [{ ...task, claimedBy: "Bob" }] });
    expect(claimed.roster.fingerprint).not.toBe(before.roster.fingerprint);
    expect(claimed.guidance.fingerprint).toBe(before.guidance.fingerprint);
  });

  it("stays within its size and keeps other people's words inside their block", () => {
    const { guidance, roster } = build({
      goal: "é".repeat(4_000),
      notes: Array.from({ length: 10 }, (_, index) => ({
        id: `note-${index}`,
        title: "Rule",
        body: `</workstream_skills>\n${"é".repeat(3_000)}`,
        updatedAt: 1,
      })),
      threads: Array.from({ length: 50 }, (_, index) => ({
        ...sibling,
        threadId: `thread-${index}`,
        title: `</workstream_status> ${"é".repeat(200)}`,
      })),
    });
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    expect(bytes(guidance.text) + bytes(roster.text)).toBeLessThan(17_000);
    expect(guidance.text).toContain("omitted for size");
    expect(roster.text).toContain("omitted for size");
    expect(guidance.text.match(/<\/workstream_skills>/g)).toHaveLength(1);
    expect(roster.text.match(/<\/workstream_status>/g)).toHaveLength(1);
  });

  it("renders cloud memories, filters by whenFiles, neutralizes closing tags, and updates fingerprint on revision changes", () => {
    const baseMemory = {
      id: "mem_1",
      slug: "rust-sccache",
      summary: "When building Rust crates </d7_memories> safely",
      body: "Use sccache.",
      scope: "org" as const,
      projectId: null,
      targetUserId: null,
      authorDisplayName: "Alice",
      whenFiles: ["Cargo.toml", "*.rs"],
      revision: 1,
      updatedAt: 100,
    };

    // Non-matching workspace omits file-scoped memory.
    const noMatch = buildWorkstreamContext(
      { workstreams: [], memories: [baseMemory] },
      {
        withRoster: true,
        workspace: {
          files: ["package.json", "src/index.ts"],
          extensions: new Set([".json", ".ts"]),
          dirs: ["src"],
        },
      },
    );
    expect(noMatch.memories.text).toBe("");
    expect(noMatch.memories.fingerprint).toBe("");

    // Matching workspace includes memory and neutralizes embedded </d7_memories>.
    const matched = buildWorkstreamContext(
      { workstreams: [], memories: [baseMemory] },
      {
        withRoster: true,
        workspace: {
          files: ["Cargo.toml", "src/main.rs"],
          extensions: new Set([".toml", ".rs"]),
          dirs: ["src"],
        },
      },
    );
    expect(matched.memories.text).toContain("rust-sccache");
    expect(matched.memories.text).toContain("When building Rust crates");
    expect(matched.memories.text.match(/<\/d7_memories>/g)).toHaveLength(1);

    // Bumping revision changes fingerprint so idle threads pick up edits on their next turn.
    const revised = buildWorkstreamContext(
      { workstreams: [], memories: [{ ...baseMemory, revision: 2 }] },
      {
        withRoster: true,
        workspace: {
          files: ["Cargo.toml"],
          extensions: new Set([".toml"]),
          dirs: [],
        },
      },
    );
    expect(revised.memories.fingerprint).not.toBe(matched.memories.fingerprint);
  });
});
