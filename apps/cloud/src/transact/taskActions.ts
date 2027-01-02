import {
  MAX_WORKSTREAM_ITEM_MOVE_IDS,
  MAX_WORKSTREAM_TASK_REORDER_IDS,
  TASK_RELATIONS,
  WORKSTREAM_ITEM_MOVE_DEPENDENCY_MODES,
} from "@t3tools/contracts/workstreams";
import * as Schema from "effect/Schema";

import type { WorkstreamItemRecord, WorkstreamSummary } from "../lib/multiplayer-types.ts";
import {
  validateWorkstreamItemPriority,
  validateWorkstreamItemProjectRepos,
  validateWorkstreamItemStatus,
  validateWorkstreamItemTags,
  validateWorkstreamTaskSchedulePatch,
  WORKSTREAM_CHECK_STATUSES,
  WORKSTREAM_TASK_STATUSES,
  type WorkstreamTaskSchedulePatch,
} from "../lib/multiplayer.ts";
import {
  action,
  refusal,
  authorOf,
  defined,
  found,
  granted,
  originOf,
  type ActionContext,
} from "./action.ts";
import {
  filled,
  filledList,
  Flag,
  Id,
  list,
  named,
  note,
  opt,
  Priority,
  PriorityOrNone,
  RelevantPaths,
  Repos,
  Tags,
  text,
  Title,
} from "./fields.ts";

const DEFAULT_AUTO_FILE_AFTER_MS = 6_000;
const MS_PER_HOUR = 3_600_000;

const Hours = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const scheduling = {
  avoidWeekends: opt(Flag),
  timezone: opt(Id),
  gateMode: opt(Schema.Literals(["none", "warn_on_failing_checks"])),
};
const Schedule = named(
  "Schedule",
  Schema.Struct({
    triggerKind: opt(Schema.Literals(["immediate", "at_time", "after_task"])),
    scheduledAtIso: opt(Id),
    dependsOnTaskId: opt(note(Id, "due once it is done")),
    delayHours: opt(note(Hours, "after that task")),
    ...scheduling,
  }),
);
type Schedule = typeof Schedule.Type;

const taskFields = {
  tags: opt(Tags),
  projectRepos: opt(Repos),
};
const Prompt = filled(50_000);

const timestamp = (iso: string, field: string): number => {
  const epochMs = Date.parse(iso);
  if (Number.isNaN(epochMs)) {
    throw refusal(400, `${field} must be a valid ISO 8601 timestamp.`);
  }
  return epochMs;
};

const valid = <A extends { readonly ok: boolean }>(checked: A) => granted(checked);

/** Without a stated or implied trigger, a new task is due now and an existing one keeps its own. */
function schedulePatch(
  input: Schedule | undefined,
  isNew: boolean,
): WorkstreamTaskSchedulePatch | undefined {
  if (input === undefined) return undefined;
  const { scheduledAtIso, delayHours, triggerKind, ...rest } = input;
  const scheduledAt =
    scheduledAtIso === undefined ? undefined : timestamp(scheduledAtIso, "scheduledAtIso");
  const trigger =
    triggerKind ??
    (rest.dependsOnTaskId !== undefined
      ? "after_task"
      : scheduledAt !== undefined
        ? "at_time"
        : isNew
          ? "immediate"
          : undefined);
  return valid(
    validateWorkstreamTaskSchedulePatch(
      defined({
        ...rest,
        triggerKind: trigger,
        scheduledAt,
        delayMs: delayHours === undefined ? undefined : Math.round(delayHours * MS_PER_HOUR),
      }),
    ),
  ).patch;
}

/** Where the work was found, which only the calling machine knows. */
const provenanceOf = ({ local }: ActionContext, relevantPaths: ReadonlyArray<string> | undefined) =>
  local.provenance === undefined
    ? {}
    : { provenance: { ...local.provenance, relevantPaths: relevantPaths ?? [] } };

/** Tells people named in an item. A suggestion still counting down tells no one. */
async function tellMentioned(
  context: ActionContext,
  { item, workstream }: { item: WorkstreamItemRecord; workstream: WorkstreamSummary },
) {
  const { org, caller, extras } = context;
  const mentioning = [item.title, item.body].filter(Boolean).join("\n");
  if (item.filingState === "pending" || mentioning.length === 0) return;
  const { uninvited } = await org
    .recordMentions({
      actorUserId: caller.userId,
      actorDisplayName: caller.displayName,
      actorAvatarUrl: caller.avatarUrl,
      actorLogin: caller.login,
      actorCanWrite: caller.canWrite,
      targetKind: "workstream",
      workstreamId: workstream.id,
      workstreamItemId: item.id,
      targetTitle: workstream.title,
      text: mentioning,
    })
    .catch(() => ({ uninvited: [] }));
  if (uninvited.length > 0) {
    extras.uninvitedMentions = [...(extras.uninvitedMentions ?? []), ...uninvited];
  }
}

interface NewItem {
  readonly workstreamId: string;
  readonly kind: "task" | "check" | "note";
  readonly title: string;
  readonly body?: string | undefined;
  readonly status?: string | undefined;
  readonly priority?: unknown;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly projectRepos?: ReadonlyArray<string> | undefined;
  readonly prompt?: string | undefined;
  readonly schedule?: WorkstreamTaskSchedulePatch | undefined;
  readonly relevantPaths?: ReadonlyArray<string> | undefined;
}

async function addItem(context: ActionContext, input: NewItem) {
  const { kind, priority, tags, projectRepos, prompt, schedule } = input;
  const created = found(
    await context.org.addWorkstreamItem(
      input.workstreamId,
      {
        kind,
        title: input.title,
        body: input.body?.trim() ?? "",
        status: valid(validateWorkstreamItemStatus(kind, input.status)).status,
        ...(priority === undefined
          ? {}
          : { priority: valid(validateWorkstreamItemPriority(kind, priority)).priority }),
        ...(tags === undefined ? {} : { tags: valid(validateWorkstreamItemTags(kind, tags)).tags }),
        ...(projectRepos === undefined
          ? {}
          : {
              projectRepos: valid(validateWorkstreamItemProjectRepos(kind, projectRepos))
                .projectRepos,
            }),
        ...(prompt === undefined ? {} : { prompt }),
        ...(schedule === undefined ? {} : { schedule }),
        ...(kind === "task" ? provenanceOf(context, input.relevantPaths) : {}),
        author: authorOf(context),
      },
      context.source,
      originOf(context),
    ),
    "Workstream",
  );
  await tellMentioned(context, created);
  return created.item;
}

const ItemStatus = Schema.Union([
  named("TaskStatus", Schema.Literals([...WORKSTREAM_TASK_STATUSES])),
  named("CheckStatus", Schema.Literals([...WORKSTREAM_CHECK_STATUSES])),
]);

export const itemActions = {
  add: action({
    doc: "Adds a task, check, or note. File tasks for follow-ups, multi-step work, or avenues left to pursue later. Only tasks take priority, tags, projectRepos, prompt and schedule.",
    writes: true,
    input: {
      workstreamId: Id,
      kind: Schema.Literals(["task", "check", "note"]),
      title: Title,
      body: opt(text(4_000)),
      status: opt(ItemStatus),
      priority: opt(Priority),
      ...taskFields,
      prompt: opt(note(Prompt, "self-contained instructions for who picks it up")),
      schedule: opt(Schedule),
      relevantPaths: opt(RelevantPaths),
    },
    returns: "Item",
    run: ({ schedule, ...item }, context) =>
      addItem(context, { ...item, schedule: schedulePatch(schedule, true) }),
  }),

  update: action({
    doc: "Changes it.",
    writes: true,
    input: {
      workstreamId: Id,
      itemId: Id,
      title: opt(Title),
      body: opt(text(4_000)),
      status: opt(ItemStatus),
      priority: opt(PriorityOrNone),
      ...taskFields,
      prompt: opt(Prompt),
      schedule: opt(Schedule),
    },
    returns: "Item",
    run: async (
      { workstreamId, itemId, priority, tags, projectRepos, schedule, ...patch },
      context,
    ) => {
      const updated = found(
        await context.org.updateWorkstreamItem(
          workstreamId,
          itemId,
          defined({
            ...patch,
            priority: priority === "none" ? null : priority,
            tags: tags && valid(validateWorkstreamItemTags("task", tags)).tags,
            projectRepos:
              projectRepos &&
              valid(validateWorkstreamItemProjectRepos("task", projectRepos)).projectRepos,
            schedule: schedulePatch(schedule, false),
          }),
          { ...authorOf(context), isAdmin: context.caller.isAdmin },
          context.source,
          originOf(context),
        ),
        "Workstream item",
      );
      if (patch.title !== undefined || patch.body !== undefined) {
        await tellMentioned(context, updated);
      }
      return updated.item;
    },
  }),

  delete: action({
    doc: "Deletes it, or dismisses a suggested task.",
    writes: true,
    input: { workstreamId: Id, itemId: Id },
    returns: "void",
    run: async ({ workstreamId, itemId }, { org, caller, source }) => {
      found(
        await org.deleteWorkstreamItem(
          workstreamId,
          itemId,
          { userId: caller.userId, isAdmin: caller.isAdmin },
          source,
        ),
        "Workstream item",
      );
    },
  }),

  move: action({
    doc: 'Moves items with their ids, claims and schedules. Refused if a task depends on one left behind, unless onDependencyConflict is "clear", which detaches it.',
    writes: true,
    legacy: { name: "d7_move_workstream_items", withoutThread: true, idempotent: false },
    input: {
      sourceWorkstreamId: Id,
      destinationWorkstreamId: Id,
      itemIds: filledList(Id, MAX_WORKSTREAM_ITEM_MOVE_IDS),
      onDependencyConflict: opt(Schema.Literals([...WORKSTREAM_ITEM_MOVE_DEPENDENCY_MODES])),
    },
    returns: "{ movedItems: Item[]; clearedDependencyItemIds: string[] }",
    run: async ({ sourceWorkstreamId, ...move }, context) => {
      const { movedItems, clearedDependencyItemIds, sourceWorkstream, destinationWorkstream } =
        granted(
          await context.org.moveWorkstreamItems(
            sourceWorkstreamId,
            defined(move),
            { ...authorOf(context), isAdmin: context.caller.isAdmin },
            context.source,
            originOf(context),
          ),
        );
      return { movedItems, clearedDependencyItemIds, sourceWorkstream, destinationWorkstream };
    },
  }),
};

const RolloutStage = Schema.Struct({
  title: Title,
  prompt: Prompt,
  summary: opt(text(2_000)),
  priority: opt(Priority),
  ...taskFields,
  scheduledAtIso: opt(Id),
  delayHoursAfterPrevious: opt(Hours),
  ...scheduling,
});

export const taskActions = {
  list: action({
    doc: "Tasks of the organization or one workstream. `ready`: can be picked up now. `suggested`: this user's suggestions that are not filed yet, in no other list.",
    input: {
      workstreamId: opt(Id),
      status: opt(
        Schema.Literals([
          "ready",
          "scheduled",
          "claimed",
          "todo",
          "in_progress",
          "review",
          "done",
          "all",
          "suggested",
        ]),
      ),
      priority: opt(PriorityOrNone),
      tags: opt(note(Tags, "tag, key:value or key:*")),
      projectRepo: opt(note(Id, 'owner/repo or "none"')),
      search: opt(filled(200)),
    },
    returns: "(Item & { workstreamTitle: string })[]",
    run: async ({ status, ...filters }, { org, caller }) => {
      const suggested = status === "suggested";
      const { tasks, pendingSuggestions } = await org.listOrgTasks(
        caller.userId,
        defined({ ...filters, status: suggested ? undefined : status }),
      );
      return (suggested ? pendingSuggestions : tasks).map(({ item, workstreamTitle }) => ({
        item,
        workstreamTitle,
      }));
    },
  }),

  get: action({
    doc: "A task, check or note by its id.",
    input: { itemId: Id },
    returns: "Item & { workstreamTitle: string }",
    run: async ({ itemId }, { org, caller }) =>
      found(await org.getWorkstreamItem(itemId, caller.userId), "Workstream item"),
  }),

  suggest: action({
    doc: "Suggests follow-up work found outside the current job, filed after a 6 second countdown unless the user dismisses it. Pick the workstream that fits its project; only if none does, create one for that project (never a generic backlog).",
    writes: true,
    input: {
      workstreamId: Id,
      title: Title,
      summary: opt(note(text(2_000), "context and why it matters")),
      prompt: note(Prompt, "self-contained instructions"),
      priority: opt(Priority),
      ...taskFields,
      schedule: opt(Schedule),
      relevantPaths: opt(RelevantPaths),
      autoFileAfterMs: opt(
        note(
          Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60_000 })),
          "0 files it at once",
        ),
      ),
    },
    returns: "Item",
    run: async (
      { summary, schedule, relevantPaths, autoFileAfterMs, tags, projectRepos, ...task },
      context,
    ) => {
      const body = summary?.trim();
      const created = found(
        await context.org.suggestTask(
          {
            ...defined({
              ...task,
              body: body || undefined,
              tags: tags && valid(validateWorkstreamItemTags("task", tags)).tags,
              projectRepos:
                projectRepos &&
                valid(validateWorkstreamItemProjectRepos("task", projectRepos)).projectRepos,
              schedule: schedulePatch(schedule, true),
            }),
            ...provenanceOf(context, relevantPaths),
            autoFileAfterMs: autoFileAfterMs ?? DEFAULT_AUTO_FILE_AFTER_MS,
            author: authorOf(context),
          },
          context.source,
          originOf(context),
        ),
        "Workstream",
      );
      await tellMentioned(context, created);
      return created.item;
    },
  }),

  act: action({
    doc: "`claim` is for this thread (takeOver only if the user asks); `pause` and `resume` its schedule; `hold`, `unhold` or `file` a suggestion counting down.",
    writes: true,
    input: {
      workstreamId: Id,
      itemId: Id,
      action: Schema.Literals([
        "claim",
        "release",
        "complete",
        "snooze",
        "pause",
        "resume",
        "hold",
        "unhold",
        "file",
      ]),
      takeOver: opt(Flag),
      outcomeSummary: opt(text(4_000)),
      untilIso: opt(note(Id, "for snooze, ISO 8601")),
    },
    returns: "Item",
    run: async (
      { workstreamId, itemId, action: act, takeOver, outcomeSummary, untilIso },
      context,
    ) => {
      const { org, caller, source } = context;
      const actor = authorOf(context);
      switch (act) {
        case "claim": {
          const { item } = granted(
            await org.claimWorkstreamTask(
              workstreamId,
              itemId,
              actor,
              {
                linkedThreadId: caller.threadId,
                linkedEnvironmentId: caller.threadId === null ? null : caller.environmentId,
                ...(takeOver === undefined ? {} : { forceTakeover: takeOver }),
              },
              source,
            ),
          );
          return { item };
        }
        case "release": {
          const { item } = granted(
            await org.releaseWorkstreamTask(workstreamId, itemId, actor, caller.isAdmin, source),
          );
          return { item };
        }
        case "complete": {
          const { item, activatedTasks } = granted(
            await org.completeWorkstreamTask(
              workstreamId,
              itemId,
              actor,
              outcomeSummary === undefined ? undefined : { outcomeSummary },
              source,
            ),
          );
          return { item, activatedTasks };
        }
        case "snooze": {
          if (untilIso === undefined) {
            throw refusal(400, "untilIso is required to snooze a task.");
          }
          const until = timestamp(untilIso, "untilIso");
          const { item } = granted(
            await org.snoozeWorkstreamTask(workstreamId, itemId, until, source),
          );
          return { item };
        }
        case "pause":
        case "resume": {
          const { item } = granted(
            await org.pauseWorkstreamTask(workstreamId, itemId, act === "pause", source),
          );
          return { item };
        }
        case "hold":
        case "unhold": {
          const { item } = granted(
            await org.holdPendingTaskSuggestion(workstreamId, itemId, caller.userId, {
              paused: act === "hold",
            }),
          );
          return { item };
        }
        case "file": {
          const filed = granted(
            await org.filePendingTaskSuggestion(
              workstreamId,
              itemId,
              caller.userId,
              undefined,
              source,
              originOf(context),
            ),
          );
          await tellMentioned(context, filed);
          return { item: filed.item };
        }
      }
    },
  }),

  reorder: action({
    doc: "Puts open tasks in this order, by default at the top.",
    writes: true,
    legacy: { name: "d7_reorder_workstream_tasks", withoutThread: true },
    input: {
      workstreamId: Id,
      taskIds: filledList(Id, MAX_WORKSTREAM_TASK_REORDER_IDS),
      beforeTaskId: opt(Id),
      afterTaskId: opt(Id),
      position: opt(Schema.Literals(["top", "bottom"])),
    },
    returns: "Workstream",
    run: async ({ workstreamId, ...order }, context) => {
      const { workstream, taskIds, itemOrders, updatedAt } = granted(
        await context.org.reorderWorkstreamTasks(
          workstreamId,
          defined(order),
          authorOf(context),
          context.source,
          originOf(context),
        ),
      );
      return { workstream, taskIds, itemOrders, updatedAt };
    },
  }),

  link: action({
    doc: "Says how this task relates to another, or with `remove` no longer does. Markdown links like [title](/workstreams/ws_…?item=wsi_…) link back by themselves.",
    writes: true,
    legacy: { name: "d7_set_task_link", withoutThread: true },
    input: {
      taskId: Id,
      otherTaskId: Id,
      relation: Schema.Literals([...TASK_RELATIONS]),
      remove: opt(Flag),
    },
    returns: "{ tasks: { taskId: string; links: object[] }[] }",
    run: async (link, { org, source }) => {
      const { updates } = granted(await org.setTaskLink(defined(link), source));
      return { tasks: updates.map(({ item }) => ({ taskId: item.id, links: item.links ?? [] })) };
    },
  }),

  /** A loop over `items.add` for a speaker, who has no code to write it in. */
  rollout: action({
    doc: "Adds the stages of a rollout as tasks, each due after the one before it.",
    writes: true,
    input: {
      workstreamId: Id,
      stages: filledList(RolloutStage, 10),
      relevantPaths: opt(list(Id, 20)),
    },
    returns: "Item[]",
    run: async ({ workstreamId, stages, relevantPaths }, context) => {
      if (stages[0]?.delayHoursAfterPrevious !== undefined) {
        throw refusal(
          400,
          "Stage 1 cannot set delayHoursAfterPrevious because there is no previous stage.",
        );
      }
      const added: Array<WorkstreamItemRecord> = [];
      for (const stage of stages) {
        const { summary, scheduledAtIso, delayHoursAfterPrevious, ...rest } = stage;
        const { avoidWeekends, timezone, gateMode, ...task } = rest;
        // A stage with its own date and no delay does not wait for the one before it.
        const previous =
          delayHoursAfterPrevious === undefined && scheduledAtIso !== undefined
            ? undefined
            : added.at(-1)?.id;
        added.push(
          await addItem(context, {
            ...task,
            workstreamId,
            kind: "task",
            body: summary?.trim() || stage.prompt,
            relevantPaths,
            schedule: schedulePatch(
              {
                scheduledAtIso,
                avoidWeekends,
                timezone,
                gateMode,
                ...(previous === undefined
                  ? {}
                  : { dependsOnTaskId: previous, delayHours: delayHoursAfterPrevious ?? 0 }),
              },
              true,
            ),
          }),
        );
      }
      return added;
    },
  }),
};
