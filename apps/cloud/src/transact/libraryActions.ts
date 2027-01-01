import * as Schema from "effect/Schema";

import { action, defined, found, type ActionContext } from "./action.ts";
import { filled, Flag, Id, list, named, note, opt, text } from "./fields.ts";

const MemoryScope = named("MemoryScope", Schema.Literals(["org", "project", "user"]));
const WhenFiles = note(list(Schema.String, 16), "globs");
const Nullable = opt(Schema.NullOr(Schema.String));
const memoryKey = (name: string) => ({ name, key: "memory" }) as const;

const memoryActor = ({ caller }: ActionContext) => ({
  userId: caller.userId,
  displayName: caller.login || caller.userId,
  avatarUrl: null,
});

export const memberActions = {
  list: action({
    doc: "Members and teams.",
    returns:
      "{ organization: string | null; members: { userId: string; login: string; displayName: string }[]; teams: { teamId: string; slug: string; name: string }[] }",
    run: async (_, { org, caller }) => {
      const [members, teams, forge] = await Promise.all([
        org.listMembers(),
        org.listTeams(caller.userId, caller.login),
        org.getForgeMeta(),
      ]);
      return {
        organization: forge?.login || null,
        members: members
          .filter(({ status }) => status === "active")
          .map(({ userId, githubLogin, displayName }) => ({
            userId,
            login: githubLogin,
            displayName: displayName || githubLogin || userId,
          })),
        teams: teams.map(({ teamId, slug, name }) => ({ teamId, slug, name })),
      };
    },
  }),
};

export const projectActions = {
  list: action({
    doc: "Cloud projects.",
    legacy: { name: "d7_list_projects", key: "projects" },
    input: { includeArchived: opt(Flag) },
    returns: "Project[]",
    run: ({ includeArchived }, { org, caller }) =>
      org.listCloudProjects(caller.userId, { includeArchived: includeArchived === true }),
  }),

  get: action({
    doc: "One cloud project.",
    legacy: { name: "d7_get_project", key: "project" },
    input: { projectId: Id },
    returns: "Project",
    run: async ({ projectId }, { org, caller }) =>
      found(await org.getCloudProject(projectId, caller.userId), "Cloud project"),
  }),

  create: action({
    doc: "Creates a cloud project, or returns the one that has the repository.",
    writes: true,
    topLevel: true,
    legacy: { name: "d7_create_project" },
    input: {
      title: filled(160),
      description: opt(text(2_000)),
      repoFullName: opt(note(Schema.String, "owner/repo")),
      remoteUrl: opt(Schema.String),
      defaultBranch: opt(Schema.String),
    },
    returns: "{ project: Project; created: boolean }",
    run: (input, { org, caller }) =>
      org.createCloudProject(defined(input), { userId: caller.userId }),
  }),

  update: action({
    doc: "Changes a cloud project.",
    writes: true,
    topLevel: true,
    legacy: { name: "d7_update_project", key: "project" },
    input: {
      projectId: Id,
      title: opt(filled(160)),
      description: opt(text(2_000)),
      repoFullName: Nullable,
      remoteUrl: Nullable,
      defaultBranch: Nullable,
      archived: opt(Flag),
    },
    returns: "Project",
    run: async ({ projectId, ...patch }, { org, caller }) =>
      found(
        await org.updateCloudProject(projectId, defined(patch), caller.userId),
        "Cloud project",
      ),
  }),
};

export const memoryActions = {
  list: action({
    doc: "Memories of the organization, a project or a person.",
    legacy: { name: "d7_list_memories", key: "memories" },
    input: {
      scope: opt(MemoryScope),
      projectId: opt(Schema.String),
      targetUserId: opt(Schema.String),
      query: opt(Schema.String),
      includeArchived: opt(Flag),
    },
    returns: "Memory[]",
    run: ({ scope, includeArchived, ...filters }, { org }) => {
      const given = Object.entries(filters).flatMap(([key, value]) =>
        value?.trim() ? [[key, value.trim()]] : [],
      );
      return org.listCloudMemories({
        ...(scope ? { scope } : {}),
        ...Object.fromEntries(given),
        includeArchived: includeArchived === true,
      });
    },
  }),

  get: action({
    doc: "One memory with its revisions.",
    legacy: { name: "d7_get_memory" },
    input: {
      memoryId: note(Id, "id or slug"),
      projectId: opt(note(Schema.String, "tells equal slugs apart")),
    },
    returns: "{ memory: Memory; revisions: object[] }",
    run: async ({ memoryId, projectId }, { org, caller }) =>
      found(
        await org.getCloudMemoryDetail(memoryId, {
          projectId: projectId?.trim() || null,
          targetUserId: caller.userId,
        }),
        "Cloud memory",
      ),
  }),

  add: action({
    doc: "Saves a memory, which threads it applies to are given.",
    writes: true,
    topLevel: true,
    legacy: { ...memoryKey("d7_add_memory"), idempotent: false },
    input: {
      slug: filled(96),
      summary: note(filled(300), "one line: when it applies"),
      body: filled(32_000),
      rationale: opt(text(2_000)),
      scope: opt(MemoryScope),
      projectId: opt(note(Schema.String, "required for scope project")),
      targetUserId: opt(note(Schema.String, "required for scope user")),
      whenFiles: opt(WhenFiles),
    },
    returns: "Memory",
    run: (input, context) =>
      context.org.createCloudMemory(defined(input), memoryActor(context), context.thread().watcher),
  }),

  update: action({
    doc: "Changes a memory and keeps the old revision.",
    writes: true,
    topLevel: true,
    legacy: memoryKey("d7_update_memory"),
    input: {
      memoryId: Id,
      slug: opt(filled(96)),
      summary: opt(filled(300)),
      body: opt(filled(32_000)),
      rationale: opt(text(2_000)),
      scope: opt(MemoryScope),
      projectId: Nullable,
      targetUserId: Nullable,
      whenFiles: opt(WhenFiles),
    },
    returns: "Memory",
    run: async ({ memoryId, ...patch }, context) =>
      found(
        await context.org.updateCloudMemory(
          memoryId,
          defined(patch),
          memoryActor(context),
          context.thread().watcher,
        ),
        "Cloud memory",
      ),
  }),

  archive: action({
    doc: "Stops giving an obsolete memory to threads.",
    writes: true,
    topLevel: true,
    legacy: memoryKey("d7_archive_memory"),
    input: { memoryId: Id, reason: opt(text(500)) },
    returns: "Memory",
    run: async ({ memoryId, reason }, context) =>
      found(
        await context.org.archiveCloudMemory(
          memoryId,
          reason ?? null,
          memoryActor(context),
          context.thread().watcher,
        ),
        "Cloud memory",
      ),
  }),

  restore: action({
    doc: "Brings an archived memory back.",
    writes: true,
    topLevel: true,
    legacy: memoryKey("d7_restore_memory"),
    input: { memoryId: Id },
    returns: "Memory",
    run: async ({ memoryId }, context) =>
      found(
        await context.org.restoreCloudMemory(
          memoryId,
          memoryActor(context),
          context.thread().watcher,
        ),
        "Cloud memory",
      ),
  }),
};
