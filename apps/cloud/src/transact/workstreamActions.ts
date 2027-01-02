import {
  DEFAULT_THREAD_ACCESS_MODE,
  parseWorkstreamCoordinatorModelSelectionInput,
  parseWorkstreamWatchFilter,
  validateWorkstreamPersistentAgentInput,
  WORKSTREAM_WATCH_EVENT_CATEGORIES,
  WORKSTREAM_WATCH_MAX_FILTER_THREADS,
  type WorkstreamCoordinatorModelSelection,
} from "@t3tools/contracts/workstreams";
import * as Schema from "effect/Schema";

import { action, refusal, defined, found, viewerOf, type ActionContext } from "./action.ts";
import { filledList, Flag, Id, list, named, note, opt, Repos, text, Title } from "./fields.ts";

const Template = named(
  "Template",
  Schema.Literals(["feature", "migration", "bug_sweep", "research", "custom"]),
);
const Status = named(
  "WorkstreamStatus",
  Schema.Literals(["active", "paused", "completed", "archived"]),
);
const PersistentAgent = Schema.Struct({
  slug: opt(Schema.String),
  description: opt(Schema.String),
});
const OptionValue = Schema.Union([Schema.String, Schema.Boolean]);
const ModelSelection = named(
  "ModelSelection",
  Schema.Struct({
    instanceId: Id,
    model: Id,
    options: opt(
      Schema.Union([
        Schema.Array(Schema.Struct({ id: Id, value: OptionValue })),
        Schema.Record(Schema.String, OptionValue),
      ]),
    ),
  }),
);
const People = opt(list(Id, 50));

const modelSelectionOf = (
  raw: unknown,
  field: string,
): WorkstreamCoordinatorModelSelection | null | undefined => {
  if (raw === undefined) return undefined;
  const parsed = parseWorkstreamCoordinatorModelSelectionInput(raw, field);
  if (!parsed.ok) throw refusal(400, parsed.error);
  return parsed.value;
};

/** Links one thread and shares it with everyone in the workstream. */
async function linkThread(
  context: ActionContext,
  workstreamId: string,
  threadId: string,
  move: boolean,
) {
  const { org, caller, local, source } = context;
  const viewer = viewerOf(context);
  const access = await org.getThreadAccess(threadId, caller.userId, caller.canWrite, caller.login);
  const described = local.threads?.find((thread) => thread.threadId === threadId);
  // Linking an unknown id would record it as this account's own.
  if (access ? access.myRole === "none" : !described) {
    throw refusal(
      404,
      `Thread \`${threadId}\` is not on this machine and is not shared through D7. Write its full id in the code.`,
    );
  }
  const { workstream } = found(await org.getWorkstream(workstreamId), "Workstream");
  const environmentId = described?.environmentId ?? access?.environmentId ?? null;
  const title = described?.title ?? access?.title ?? "";
  const shared =
    !access || access.ownerUserId === caller.userId
      ? await org
          .updateThreadAccess({
            threadId,
            environmentId,
            ...(title.trim() ? { title } : {}),
            actingUserId: caller.userId,
            actingDisplayName: caller.displayName,
            actingAvatarUrl: caller.avatarUrl,
            actingCanWrite: caller.canWrite,
            actingUserLogin: caller.login,
            ...(access ? {} : { accessMode: DEFAULT_THREAD_ACCESS_MODE }),
            addCollaboratorUserIds: workstream.participantUserIds,
            addCollaboratorTeamIds: workstream.participantTeamIds,
          })
          .catch(() => null)
      : null;
  const others = move
    ? (await org.listThreadWorkstreamLinks(threadId))
        .map((link) => link.workstreamId)
        .filter((id) => id !== workstreamId)
    : [];
  found(
    await org.linkWorkstreamThread(
      workstreamId,
      {
        threadId,
        environmentId,
        title,
        ownerUserId: shared?.ownerUserId ?? access?.ownerUserId ?? caller.userId,
        ownerDisplayName:
          shared?.ownerDisplayName ?? access?.ownerDisplayName ?? caller.displayName,
        branch: described?.branch ?? null,
      },
      viewer,
      source,
    ),
    "Workstream",
  );
  for (const other of others) await org.unlinkWorkstreamThread(other, threadId, viewer, source);
  return { threadId, ...(title ? { title } : {}), movedFrom: others };
}

const threadIdsOr = (context: ActionContext, threadIds: ReadonlyArray<string> | undefined) => [
  ...new Set(threadIds ?? [context.thread().watcher]),
];

export const workstreamActions = {
  list: action({
    doc: "The organization's workstreams.",
    input: { teamSlug: opt(Id), includeThreads: opt(Flag) },
    returns: "(Workstream & { threads?: Thread[] })[]",
    run: ({ teamSlug, includeThreads }, context) =>
      includeThreads
        ? context.org.listWorkstreamsWithThreads(teamSlug ?? null, viewerOf(context))
        : context.org.listWorkstreams(teamSlug ?? null),
  }),

  get: action({
    doc: "One workstream with all that is in it.",
    input: { workstreamId: Id },
    returns: "{ workstream: Workstream; items: Item[]; threads: Thread[] }",
    run: async ({ workstreamId }, context) =>
      found(
        await context.org.getWorkstream(workstreamId, viewerOf(context), context.source, {
          acknowledgeObserved: true,
        }),
        "Workstream",
      ),
  }),

  find: action({
    doc: "One workstream.",
    input: { workstreamId: Id },
    returns: "Workstream",
    run: ({ workstreamId }, { org }) =>
      Promise.resolve(found(org.getWorkstreamSummary(workstreamId), "Workstream")),
  }),

  items: action({
    doc: "Its tasks, checks and notes, as they are now.",
    input: { workstreamId: Id },
    returns: "Item[]",
    run: async ({ workstreamId }, { org, source }) =>
      found(await org.listWorkstreamItems(workstreamId, source), "Workstream"),
  }),

  threads: action({
    doc: "Its threads, with what each is doing now.",
    input: { workstreamId: Id },
    returns: "Thread[]",
    run: async ({ workstreamId }, context) =>
      found(
        await context.org.listWorkstreamThreads(workstreamId, viewerOf(context), context.source),
        "Workstream",
      ),
  }),

  catchUp: action({
    doc: "Where work stands, in Markdown, for 'catch me up' and handovers. Without workstreamId: this thread's workstreams; with `all`, or if it has none, all the user's active ones.",
    input: { workstreamId: opt(Id), all: opt(Flag) },
    returns: "{ workstreamId: string; title: string; summary: string }[]",
    run: async ({ workstreamId, all }, context) =>
      found(
        await context.org.catchUp(
          {
            workstreamId: workstreamId ?? null,
            threadId: workstreamId || all ? null : context.caller.threadId,
          },
          viewerOf(context),
        ),
        "Workstream",
      ),
  }),

  create: action({
    doc: "Creates a workstream (with a clear title and goal). projectRepos defaults to this checkout's repository. Set linkCurrentThread: true when this thread's work or tasks belong to it; if unsure, offer that to the user.",
    writes: true,
    input: {
      title: Title,
      goal: opt(text(2_000)),
      template: opt(Template),
      teamSlug: opt(Id),
      teamId: opt(Id),
      projectRepos: opt(Repos),
      coordinatorModelSelection: opt(Schema.NullOr(ModelSelection)),
      persistentAgent: opt(note(PersistentAgent, "publishes it on the agent roster")),
      linkCurrentThread: opt(Flag),
    },
    returns: "Workstream",
    run: async (
      { linkCurrentThread, coordinatorModelSelection, persistentAgent, ...fields },
      context,
    ) => {
      const { org, caller, local, extras } = context;
      const modelSelection = modelSelectionOf(
        coordinatorModelSelection,
        "coordinatorModelSelection",
      );
      const agent =
        persistentAgent === undefined
          ? undefined
          : validateWorkstreamPersistentAgentInput(persistentAgent, {
              title: fields.title,
              goal: fields.goal ?? "",
            });
      if (agent && !agent.ok) throw refusal(400, agent.error);
      const repo = (
        local.provenance?.checkouts as ReadonlyArray<{ readonly repoFullName?: string | null }>
      )?.[0]?.repoFullName;
      const created = await org.createWorkstream({
        ...defined(fields),
        ...(fields.projectRepos === undefined && repo ? { projectRepos: [repo] } : {}),
        ...(modelSelection === undefined ? {} : { coordinatorModelSelection: modelSelection }),
        ...(agent
          ? { persistentAgent: agent.value, persistentAgentExplicitSlug: agent.explicitSlug }
          : {}),
        createdByUserId: caller.userId,
      });
      if (linkCurrentThread) {
        await linkThread(context, created.id, context.thread().watcher, false);
        return (await org.getWorkstream(created.id, viewerOf(context)))?.workstream ?? created;
      }
      if (linkCurrentThread === undefined) {
        extras.machine = {
          ...extras.machine,
          createdWorkstreamIds: [...(extras.machine?.createdWorkstreamIds ?? []), created.id],
        };
      }
      return created;
    },
  }),

  update: action({
    doc: '`status: "archived"` retires it and keeps its history; `persistentAgent: null` takes it off the roster.',
    writes: true,
    input: {
      workstreamId: Id,
      title: opt(Title),
      goal: opt(text(2_000)),
      status: opt(Status),
      template: opt(Template),
      teamSlug: opt(Schema.NullOr(Id)),
      teamId: opt(Schema.NullOr(Id)),
      projectRepos: opt(Repos),
      coordinatorModelSelection: opt(Schema.NullOr(ModelSelection)),
      persistentAgent: opt(Schema.NullOr(PersistentAgent)),
    },
    returns: "Workstream",
    run: async ({ workstreamId, coordinatorModelSelection, ...patch }, context) => {
      const modelSelection = modelSelectionOf(
        coordinatorModelSelection,
        "coordinatorModelSelection",
      );
      return found(
        await context.org.updateWorkstream(
          workstreamId,
          {
            ...defined(patch),
            ...(modelSelection === undefined ? {} : { coordinatorModelSelection: modelSelection }),
          },
          context.source,
        ),
        "Workstream",
      );
    },
  }),

  delete: action({
    doc: "Deletes it for everyone, permanently. Only when the user asks; otherwise archive it.",
    writes: true,
    input: { workstreamId: Id },
    returns: "void",
    run: async ({ workstreamId }, { org }) => {
      if (!(await org.deleteWorkstream(workstreamId))) throw refusal(404, "Workstream not found.");
    },
  }),

  merge: action({
    doc: "Moves everything and everyone from the others into the one that stays and removes the others. Permanent, and everyone in any of them can then open all the threads: only what the user names or confirms.",
    writes: true,
    input: { intoWorkstreamId: Id, workstreamIds: filledList(Id, 20) },
    returns: "{ workstream: Workstream; items: Item[]; threads: Thread[] }",
    run: async ({ intoWorkstreamId, workstreamIds }, context) => {
      if (workstreamIds.includes(intoWorkstreamId)) {
        throw refusal(400, "workstreamIds names the workstreams that go away, not the one kept.");
      }
      const { caller } = context;
      return found(
        await context.org.mergeWorkstreams(
          intoWorkstreamId,
          workstreamIds,
          {
            ...viewerOf(context),
            displayName: caller.displayName,
            avatarUrl: caller.avatarUrl,
          },
          context.source,
        ),
        "Workstream",
      );
    },
  }),

  updateParticipants: action({
    doc: "Participants can open all its threads: add only whom the user names.",
    writes: true,
    input: {
      workstreamId: Id,
      addUserIds: People,
      removeUserIds: People,
      addTeamIds: People,
      removeTeamIds: People,
    },
    returns: "Workstream",
    run: async ({ workstreamId, ...changes }, { org, source }) => {
      if (!Object.values(changes).some((ids) => ids !== undefined && ids.length > 0)) {
        throw refusal(400, "Name at least one person or team to add or remove.");
      }
      return found(
        await org.updateWorkstreamParticipants(workstreamId, defined(changes), source),
        "Workstream",
      );
    },
  }),

  setCoordinator: action({
    doc: "Makes this thread the coordinator, replacing any other, and starts its watch; `active: false` steps down.",
    writes: true,
    topLevel: true,
    legacy: { name: "d7_set_workstream_coordinator" },
    input: {
      workstreamId: Id,
      active: Flag,
      modelSelection: opt(Schema.NullOr(ModelSelection)),
    },
    returns:
      "{ coordinator: object | null; previousThreadId: string | null; handoff: object | null }",
    run: async ({ workstreamId, active, modelSelection: rawSelection }, context) => {
      const { org, caller, extras } = context;
      const modelSelection = modelSelectionOf(rawSelection, "modelSelection");
      const thread = context.thread();
      const result = await org.setWorkstreamCoordinator(
        workstreamId,
        active
          ? {
              threadId: thread.watcher,
              ...(caller.environmentId ? { environmentId: caller.environmentId } : {}),
              ...(modelSelection === undefined ? {} : { modelSelection }),
              ownerUserId: caller.userId,
              ownerDisplayName: caller.displayName,
              ownerAvatarUrl: caller.avatarUrl,
              ownerLogin: caller.login,
              machineId: thread.machine,
            }
          : null,
        viewerOf(context),
        thread,
      );
      const { workstream, previousThreadId, handoff } = found(result, "Active workstream");
      const assigned = {
        workstreamId,
        workstreamTitle: workstream.title,
        workstreamGoal: workstream.goal,
        persistentAgent: workstream.persistentAgent ?? null,
        coordinator: workstream.coordinator ?? null,
      };
      if (active && workstream.coordinator) {
        extras.machine = {
          ...extras.machine,
          coordinating: {
            workstreamId,
            title: workstream.title,
            description: workstream.persistentAgent?.description || workstream.goal,
            avatarSeed: workstream.coordinator.avatarSeed,
          },
        };
      }
      return { ...assigned, previousThreadId, handoff: handoff ?? null };
    },
  }),

  events: action({
    doc: "The event log. What it returns counts as seen by this thread's watch.",
    legacy: { name: "d7_list_workstream_events" },
    input: {
      workstreamId: Id,
      sinceSeq: opt(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      limit: opt(
        note(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })), "default 50"),
      ),
    },
    returns:
      "{ events: { seq: number; type: string; summary: string; itemId: string | null; threadId: string | null; prUrl: string | null; createdAt: number }[]; latestSeq: number }",
    run: async ({ workstreamId, ...range }, context) => {
      const { org } = context;
      const thread = context.thread();
      const result = found(
        await org.listWorkstreamEvents(workstreamId, viewerOf(context), defined(range)),
        "Workstream",
      );
      if (result.events.length > 0) {
        if (result.latestSeq > 0) {
          await org
            .acknowledgeCoordinatorEvents(workstreamId, thread.watcher, result.latestSeq)
            .catch(() => undefined);
        }
        await org
          .acknowledgeWatchedEvents(
            workstreamId,
            thread,
            result.events.map((event) => event.seq),
          )
          .catch(() => undefined);
      }
      return result;
    },
  }),

  watch: action({
    doc: "Wakes this thread when the workstream changes. Handle what it returns now, then end your turn. Without threadIds and events: on everything. `lifecycle`: threads settled, archived or linked; `status`: runs finished, failed or needing the user.",
    writes: true,
    topLevel: true,
    legacy: { name: "d7_select" },
    input: {
      workstreamId: Id,
      action: Schema.Literals(["add", "remove"]),
      threadIds: opt(filledList(Id, WORKSTREAM_WATCH_MAX_FILTER_THREADS)),
      events: opt(
        Schema.Array(Schema.Literals([...WORKSTREAM_WATCH_EVENT_CATEGORIES])).check(
          Schema.isMinLength(1),
        ),
      ),
    },
    returns: "{ watching: boolean; workstream?: Workstream; items?: Item[]; threads?: Thread[] }",
    run: async ({ workstreamId, action: change, ...filter }, context) => {
      const thread = context.thread();
      const adding = change === "add";
      if (!adding && Object.values(filter).some((value) => value !== undefined)) {
        throw refusal(400, "Pass only workstreamId to remove a watch.");
      }
      const parsed = adding ? parseWorkstreamWatchFilter(defined(filter)) : undefined;
      if (parsed && !parsed.ok) throw refusal(400, parsed.error);
      const result = found(
        await context.org.setWorkstreamWatch(workstreamId, thread, adding, parsed?.filter),
        "Active workstream",
      );
      context.watchesChanged();
      return result;
    },
  }),

  suggestClose: action({
    doc: "Shows the user a card to close the finished workstream and settle its threads. Refused while a task is open or another thread is working.",
    writes: true,
    topLevel: true,
    legacy: { name: "d7_suggest_close_workstream" },
    input: {
      workstreamId: Id,
      summary: opt(note(text(2_000), "what was accomplished")),
    },
    returns: "{ ok: true; message: string }",
    run: async ({ workstreamId, summary }, context) => {
      const reply = await context.org.suggestCloseWorkstream(
        workstreamId,
        { summary },
        context.thread(),
      );
      if (!reply.ok) {
        const blockers = [
          ...(reply.incompleteTasks ?? []).map(({ id, title }) => `task ${id} "${title}"`),
          ...(reply.workingThreads ?? []).map(
            ({ threadId, title }) => `thread ${threadId} "${title}"`,
          ),
        ];
        throw refusal(
          reply.status,
          blockers.length > 0 ? `${reply.error} Open: ${blockers.join(", ")}.` : reply.error,
        );
      }
      context.extras.workstreamCloseSuggestion = reply.suggestion;
      return {
        ok: true,
        message: `Suggested closing workstream "${reply.suggestion.title}". Wait for the user to confirm via the card.`,
      };
    },
  }),
};

export const threadActions = {
  link: action({
    doc: "Links threads, by default this one, and shares them with everyone in the workstream. `move` also takes them out of their other workstreams. Write full thread ids in the code.",
    writes: true,
    input: { workstreamId: Id, threadIds: opt(filledList(Id, 50)), move: opt(Flag) },
    returns: "{ threadId: string; title?: string; movedFrom: string[] }[]",
    run: async ({ workstreamId, threadIds, move }, context) => {
      const linked = [];
      for (const threadId of threadIdsOr(context, threadIds)) {
        linked.push(await linkThread(context, workstreamId, threadId, move === true));
      }
      return linked;
    },
  }),

  unlink: action({
    doc: "Unlinks threads, by default this one. People keep the access they got through it.",
    writes: true,
    input: { workstreamId: Id, threadIds: opt(filledList(Id, 50)) },
    returns: "void",
    run: async ({ workstreamId, threadIds }, context) => {
      for (const threadId of threadIdsOr(context, threadIds)) {
        found(
          await context.org.unlinkWorkstreamThread(
            workstreamId,
            threadId,
            viewerOf(context),
            context.source,
          ),
          "Workstream",
        );
      }
    },
  }),
};
