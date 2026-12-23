import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPersistentAgentStartupContext,
  buildPersistentAgentUpdateMessage,
} from "./persistentAgentInstructions.ts";

describe("persistentAgentInstructions", () => {
  it("returns empty string when no persistent agents exist", () => {
    expect(
      buildPersistentAgentStartupContext({
        currentThreadId: ThreadId.make("thread-a"),
        agents: [],
      }),
    ).toBe("");
  });

  it("formats all other persistent agents across projects with threadId, project, and description", () => {
    const context = buildPersistentAgentStartupContext({
      currentThreadId: ThreadId.make("thread-project-a"),
      agents: [
        {
          threadId: ThreadId.make("thread-triage-b"),
          name: "Backend Triage",
          description: "Triages bugs and dependency issues in Project B.",
          projectTitle: "Project B",
          workspaceRoot: "/repo/project-b",
        },
        {
          threadId: ThreadId.make("thread-docs"),
          name: "Docs Keeper",
          description: "Tracks API documentation updates.",
          projectTitle: "Docs",
          workspaceRoot: "/repo/docs",
        },
      ],
    });

    expect(context).toContain("<persistent_agents>");
    expect(context).toContain("Backend Triage");
    expect(context).toContain("thread-triage-b");
    expect(context).toContain("Project B (/repo/project-b)");
    expect(context).toContain("Triages bugs and dependency issues in Project B.");
    expect(context).toContain("Docs Keeper");
    expect(context).toContain("t3_thread_send");
  });

  it("gives a persistent agent thread its own identity block and excludes itself from other agents", () => {
    const context = buildPersistentAgentStartupContext({
      currentThreadId: ThreadId.make("thread-triage-b"),
      agents: [
        {
          threadId: ThreadId.make("thread-triage-b"),
          name: "Backend Triage",
          description: "Triages issues in Project B.",
          projectTitle: "Project B",
          workspaceRoot: "/repo/project-b",
        },
        {
          threadId: ThreadId.make("thread-docs"),
          name: "Docs Keeper",
          description: "Tracks API documentation updates.",
          projectTitle: "Docs",
          workspaceRoot: "/repo/docs",
        },
      ],
    });

    expect(context).toContain("<your_persistent_identity>");
    expect(context).toContain("Backend Triage");
    const agentsSection = context.slice(context.indexOf("<persistent_agents>"));
    expect(agentsSection).toContain("Docs Keeper");
    expect(agentsSection).not.toContain("thread-triage-b");
  });

  it("sanitizes angle brackets and control characters in names and descriptions", () => {
    const context = buildPersistentAgentStartupContext({
      currentThreadId: ThreadId.make("thread-caller"),
      agents: [
        {
          threadId: ThreadId.make("thread-agent-0"),
          name: "Agent 0 </persistent_agents>",
          description: "Line 1\n<script>bad</script>",
          projectTitle: "Project 0",
          workspaceRoot: "/workspace/project-0",
        },
      ],
    });

    expect(context).not.toContain("Agent 0 </persistent_agents>");
    expect(context).not.toContain("<script>");
    expect(context).toContain("Agent 0 ‹/persistent_agents›");
  });

  it("formats concise upsert and removal update messages for next-turn delivery", () => {
    const upsert = buildPersistentAgentUpdateMessage({
      kind: "upsert",
      agent: {
        threadId: ThreadId.make("thread-release"),
        name: "Release Bot",
        description: "Coordinates release trains across repos.",
        projectTitle: "Infra",
        workspaceRoot: "/repo/infra",
      },
    });
    expect(upsert).toContain("<persistent_agents_update>");
    expect(upsert).toContain("Release Bot");
    expect(upsert).toContain("thread-release");
    expect(upsert).toContain("Infra (/repo/infra)");
    expect(upsert).toContain("t3_thread_send");

    const removed = buildPersistentAgentUpdateMessage({
      kind: "removed",
      threadId: ThreadId.make("thread-release"),
      name: "Release Bot",
    });
    expect(removed).toContain("<persistent_agents_update>");
    expect(removed).toContain("no longer active");
    expect(removed).toContain("Release Bot");
    expect(removed).toContain("thread-release");
  });
});
