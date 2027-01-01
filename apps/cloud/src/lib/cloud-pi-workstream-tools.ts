import { workstreamSelection } from "@t3tools/contracts/workstreams";
import { defineTool, type Extension } from "./cloud-pi-tool.ts";
import {
  arr,
  bool,
  int,
  lit,
  nullable,
  num,
  obj,
  opt,
  str,
  union,
} from "@earendil-works/pi-schema";
import type {
  WorkstreamCheckStatus,
  WorkstreamItemKind,
  WorkstreamStatus,
  WorkstreamTaskStatus,
  WorkstreamTemplate,
} from "./multiplayer-types.ts";
import { orgStub, userProfileStub, type AppEnv } from "../env.ts";
import type { WorkstreamTaskSchedulePatch } from "./multiplayer.ts";
import { hasDockyardPermission } from "./permissions.ts";
import { callThreadTool } from "../workstreams/threadTools.ts";
import type { Watcher } from "../workstreams/workstreamWatches.ts";

export interface CloudPiWorkstreamHost {
  readonly env: AppEnv;
  readonly getMachineInfo: () => {
    readonly owner: string;
    readonly environmentId: string;
    readonly machineId: string;
  } | null;
  readonly getActiveThreadId: (conversationId?: string) => string | null;
  readonly getWorkstreamOrgId?: (threadId: string) => string | null;
  readonly canMutate?: (conversationId?: string) => boolean;
  readonly onToolStart?: (call: {
    readonly conversationId?: string;
    readonly name: string;
    readonly input: string;
  }) => void;
  readonly onToolEnd?: (call: {
    readonly conversationId?: string;
    readonly name: string;
    readonly input: string;
    readonly output: string;
    readonly isError?: boolean;
  }) => void;
}

interface ResolvedOrgCaller {
  readonly orgId: string;
  readonly org: ReturnType<typeof orgStub>;
  readonly owner: string;
  readonly login: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly isAdmin: boolean;
  readonly canWrite: boolean;
  readonly environmentId: string;
  readonly machineId: string;
  readonly threadId: string;
  readonly viewer: {
    readonly userId: string;
    readonly userLogin: string;
    readonly canWrite: boolean;
  };
  readonly watcher: Watcher;
}

function requireWrite(caller: ResolvedOrgCaller): void {
  if (!caller.canWrite) {
    throw new Error(
      "Your organization role does not permit workstream write operations (missing threads:write).",
    );
  }
}

export async function resolveCloudWorkstreamOrgCaller(
  host: Pick<
    CloudPiWorkstreamHost,
    "env" | "getMachineInfo" | "getActiveThreadId" | "getWorkstreamOrgId"
  >,
  conversationId?: string,
  requestedOrgId?: string,
): Promise<ResolvedOrgCaller> {
  const info = host.getMachineInfo();
  if (!info) {
    throw new Error("Cloud environment is not enrolled with a Dockyard 7 account.");
  }
  const threadId = host.getActiveThreadId(conversationId) ?? `cloud-thread-${info.environmentId}`;
  const boundOrgId = host.getWorkstreamOrgId?.(threadId) ?? null;
  const profileStub = userProfileStub(host.env, info.owner);
  const [profile, cachedOrgs, activeOrgId] = await Promise.all([
    profileStub.getProfile().catch(() => null),
    profileStub.listCachedOrgs().catch(() => []),
    profileStub.getActiveOrgId().catch(() => null),
  ]);
  const candidateOrgIds: string[] = [];
  if (requestedOrgId?.trim()) {
    candidateOrgIds.push(requestedOrgId.trim());
  } else {
    if (boundOrgId) candidateOrgIds.push(boundOrgId);
    if (activeOrgId && !candidateOrgIds.includes(activeOrgId)) candidateOrgIds.push(activeOrgId);
    for (const org of cachedOrgs) {
      if (!org.isPersonal && !candidateOrgIds.includes(org.orgId)) {
        candidateOrgIds.push(org.orgId);
      }
    }
    for (const org of cachedOrgs) {
      if (!candidateOrgIds.includes(org.orgId)) {
        candidateOrgIds.push(org.orgId);
      }
    }
  }
  if (candidateOrgIds.length === 0) {
    throw new Error("No Dockyard 7 organization is linked to this account.");
  }
  let resolvedOrgId: string | null = null;
  let resolvedOrg: ReturnType<typeof orgStub> | null = null;
  let resolvedAccess: Awaited<ReturnType<ReturnType<typeof orgStub>["getActiveMemberAccess"]>> =
    null;
  for (const candidateId of candidateOrgIds) {
    const stub = orgStub(host.env, candidateId);
    const access = await stub.getActiveMemberAccess(info.owner).catch(() => null);
    if (access) {
      resolvedOrgId = candidateId;
      resolvedOrg = stub;
      resolvedAccess = access;
      break;
    }
  }
  if (!resolvedOrgId || !resolvedOrg || !resolvedAccess) {
    throw new Error("No active Dockyard 7 organization membership found for this account.");
  }
  const login = profile?.login?.trim() || info.owner;
  const displayName = profile?.displayName?.trim() || login;
  const avatarUrl = profile?.avatarUrl ?? null;
  const canWrite = resolvedAccess.isAdmin || hasDockyardPermission(resolvedAccess, "threads:write");
  return {
    orgId: resolvedOrgId,
    org: resolvedOrg,
    owner: info.owner,
    login,
    displayName,
    avatarUrl,
    isAdmin: resolvedAccess.isAdmin,
    canWrite,
    environmentId: info.environmentId,
    machineId: info.machineId,
    threadId,
    viewer: { userId: info.owner, userLogin: login, canWrite },
    watcher: {
      owner: info.owner,
      login,
      machine: info.machineId,
      watcher: threadId,
    },
  };
}

function resolveOrgCaller(
  host: CloudPiWorkstreamHost,
  conversationId?: string,
  requestedOrgId?: string,
): Promise<ResolvedOrgCaller> {
  return resolveCloudWorkstreamOrgCaller(host, conversationId, requestedOrgId);
}

function formatJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (text.length <= 24_000) return text;
  return `${text.slice(0, 24_000)}\n... [truncated ${text.length - 24_000} chars]`;
}

function toSchedulePatch(input?: {
  readonly triggerKind?: "immediate" | "at_time" | "after_task";
  readonly scheduledAtIso?: string;
  readonly dependsOnTaskId?: string;
  readonly delayHours?: number;
  readonly avoidWeekends?: boolean;
  readonly timezone?: string;
  readonly gateMode?: "none" | "warn_on_failing_checks";
}): WorkstreamTaskSchedulePatch | undefined {
  if (!input) return undefined;
  const scheduledAt =
    input.scheduledAtIso !== undefined ? Date.parse(input.scheduledAtIso) : undefined;
  if (scheduledAt !== undefined && !Number.isFinite(scheduledAt)) {
    throw new Error(`Invalid scheduledAtIso timestamp: ${input.scheduledAtIso}`);
  }
  const triggerKind =
    input.triggerKind ??
    (input.dependsOnTaskId ? "after_task" : scheduledAt !== undefined ? "at_time" : "immediate");
  return {
    triggerKind,
    ...(scheduledAt !== undefined ? { scheduledAt } : {}),
    ...(input.dependsOnTaskId !== undefined ? { dependsOnTaskId: input.dependsOnTaskId } : {}),
    ...(input.delayHours !== undefined
      ? { delayMs: Math.round(input.delayHours * 3_600_000) }
      : {}),
    ...(input.avoidWeekends !== undefined ? { avoidWeekends: input.avoidWeekends } : {}),
    ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
    ...(input.gateMode !== undefined ? { gateMode: input.gateMode } : {}),
  };
}

const scheduleInputSchema = obj({
  triggerKind: opt(union([lit("immediate"), lit("at_time"), lit("after_task")])),
  scheduledAtIso: opt(str({ description: "Due time (ISO-8601)." })),
  dependsOnTaskId: opt(str({ description: "Prerequisite task id." })),
  delayHours: opt(num({ description: "Hours after dependency." })),
  avoidWeekends: opt(bool()),
  timezone: opt(str()),
  gateMode: opt(union([lit("none"), lit("warn_on_failing_checks")])),
});

const itemStatusSchema = union([
  lit("ready"),
  lit("in_progress"),
  lit("blocked"),
  lit("done"),
  lit("pending"),
  lit("passing"),
  lit("failing"),
]);

const workstreamTemplateSchema = union([
  lit("feature"),
  lit("migration"),
  lit("bug_sweep"),
  lit("research"),
  lit("custom"),
]);

const workstreamStatusSchema = union([
  lit("active"),
  lit("paused"),
  lit("completed"),
  lit("archived"),
]);

/**
 * Registers the full Dockyard 7 workstream & team toolset (`d7_*`) directly against `OrgDO`
 * inside Cloudflare Workers so cloud threads and workstream coordinators have complete parity.
 */
export function createCloudPiWorkstreamExtension(host: CloudPiWorkstreamHost): Extension {
  const runTool = async <T>(
    name: string,
    args: unknown,
    fn: (conversationId?: string) => Promise<T>,
    options?: { readonly conversationId?: string | number; readonly mutating?: boolean },
  ) => {
    const inputSummary = JSON.stringify(args);
    const conversationId =
      options?.conversationId !== undefined ? String(options.conversationId) : undefined;
    if (options?.mutating && host.canMutate && !host.canMutate(conversationId)) {
      return {
        output: [
          {
            type: "text" as const,
            text: "Error: Mutating tools are disabled in plan / read-only mode.",
          },
        ],
        isError: true,
      };
    }
    host.onToolStart?.({
      ...(conversationId ? { conversationId } : {}),
      name,
      input: inputSummary,
    });
    try {
      const result = await fn(conversationId);
      const text = formatJson(result);
      host.onToolEnd?.({
        ...(conversationId ? { conversationId } : {}),
        name,
        input: inputSummary,
        output: text,
        isError: false,
      });
      return { output: [{ type: "text" as const, text }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      host.onToolEnd?.({
        ...(conversationId ? { conversationId } : {}),
        name,
        input: inputSummary,
        output: message,
        isError: true,
      });
      return { output: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
    }
  };

  const invokeCatalogTool = async (
    caller: ResolvedOrgCaller,
    name: string,
    args: Readonly<Record<string, unknown>>,
  ) => {
    const res = await callThreadTool(
      caller.org,
      caller.watcher,
      { name, arguments: args },
      {
        environmentId: caller.environmentId,
        displayName: caller.displayName,
        avatarUrl: caller.avatarUrl,
        isAdmin: caller.isAdmin,
      },
    );
    const data = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      throw new Error(
        (data as { error?: string } | null)?.error ?? `${name} failed (${res.status})`,
      );
    }
    return data;
  };

  const listWorkstreams = defineTool({
    name: "d7_list_workstreams",
    description:
      "List Dockyard 7 workstreams in the active organization. Pass includeThreads=true to include linked threads.",
    replay: "safe",
    parameters: obj({
      teamSlug: opt(str({ description: "Optional team slug filter." })),
      includeThreads: opt(bool({ description: "Include each workstream's linked threads." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_list_workstreams",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          const workstreams = args.includeThreads
            ? await caller.org.listWorkstreamsWithThreads(args.teamSlug ?? null, caller.viewer)
            : await caller.org.listWorkstreams(args.teamSlug ?? null);
          return { orgId: caller.orgId, workstreams };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const createWorkstream = defineTool({
    name: "d7_create_workstream",
    description: "Create a shared Dockyard 7 workstream.",
    replay: "unsafe",
    parameters: obj({
      title: str({ description: "Workstream title." }),
      goal: opt(str({ description: "Goal or desired outcome." })),
      template: opt(workstreamTemplateSchema),
      teamSlug: opt(str()),
      teamId: opt(str()),
      projectRepos: opt(arr(str(), { description: "Repository slugs (first is primary)." })),
      linkCurrentThread: opt(bool({ description: "Link this thread immediately." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_create_workstream",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const workstream = await caller.org.createWorkstream({
            title: args.title,
            ...(args.goal !== undefined ? { goal: args.goal } : {}),
            ...(args.template !== undefined
              ? { template: args.template as WorkstreamTemplate }
              : {}),
            ...(args.teamSlug !== undefined ? { teamSlug: args.teamSlug } : {}),
            ...(args.teamId !== undefined ? { teamId: args.teamId } : {}),
            ...(args.projectRepos !== undefined ? { projectRepos: args.projectRepos } : {}),
            createdByUserId: caller.owner,
          });
          if (args.linkCurrentThread) {
            await caller.org.linkWorkstreamThread(
              workstream.id,
              {
                threadId: caller.threadId,
                environmentId: caller.environmentId,
                ownerUserId: caller.owner,
                ownerDisplayName: caller.displayName,
              },
              caller.viewer,
              caller.watcher,
            );
          }
          return { workstream };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const getWorkstream = defineTool({
    name: "d7_get_workstream",
    description:
      "Read a Dockyard 7 workstream: its goal, tasks, checks, notes, and every linked thread's status, recap, and pull requests.",
    replay: "safe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID (e.g. ws_...)." }),
    }),
    execute: (args, api) =>
      runTool(
        "d7_get_workstream",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          const detail = await caller.org.getWorkstream(
            args.workstreamId,
            caller.viewer,
            caller.watcher,
          );
          if (!detail) throw new Error(`Workstream ${args.workstreamId} not found.`);
          return detail;
        },
        { conversationId: api?.conversationId },
      ),
  });

  const updateWorkstream = defineTool({
    name: "d7_update_workstream",
    description: "Update a workstream's title, goal, status, template, team, or project repos.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      title: opt(str({ description: "Updated title." })),
      goal: opt(str({ description: "Updated goal." })),
      status: opt(workstreamStatusSchema),
      template: opt(workstreamTemplateSchema),
      teamSlug: opt(nullable(str())),
      teamId: opt(nullable(str())),
      projectRepos: opt(arr(str())),
    }),
    execute: (args, api) =>
      runTool(
        "d7_update_workstream",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const updated = await caller.org.updateWorkstream(
            args.workstreamId,
            {
              ...(args.title !== undefined ? { title: args.title } : {}),
              ...(args.goal !== undefined ? { goal: args.goal } : {}),
              ...(args.status !== undefined ? { status: args.status as WorkstreamStatus } : {}),
              ...(args.template !== undefined
                ? { template: args.template as WorkstreamTemplate }
                : {}),
              ...(args.teamSlug !== undefined ? { teamSlug: args.teamSlug } : {}),
              ...(args.teamId !== undefined ? { teamId: args.teamId } : {}),
              ...(args.projectRepos !== undefined ? { projectRepos: args.projectRepos } : {}),
            },
            caller.watcher,
          );
          if (!updated) throw new Error(`Workstream ${args.workstreamId} not found.`);
          return updated;
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const deleteWorkstream = defineTool({
    name: "d7_delete_workstream",
    description: "Permanently delete a Dockyard 7 workstream and its items.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID to delete." }),
    }),
    execute: (args, api) =>
      runTool(
        "d7_delete_workstream",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const deleted = await caller.org.deleteWorkstream(args.workstreamId);
          if (!deleted) throw new Error(`Workstream ${args.workstreamId} not found.`);
          return { workstreamId: args.workstreamId, deleted: true };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const addWorkstreamItem = defineTool({
    name: "d7_add_workstream_item",
    description: "Add a task, check, or note to a Dockyard 7 workstream.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      kind: union([lit("task"), lit("check"), lit("note")]),
      title: str({ description: "Short title for the item." }),
      body: opt(str({ description: "Optional markdown body or details." })),
      status: opt(itemStatusSchema),
      prompt: opt(str({ description: "Self-contained prompt for pickupable tasks." })),
      autoFileAfterMs: opt(int({ minimum: 0 })),
      schedule: opt(scheduleInputSchema),
    }),
    execute: (args, api) =>
      runTool(
        "d7_add_workstream_item",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const schedule = toSchedulePatch(args.schedule);
          const created = await caller.org.addWorkstreamItem(
            args.workstreamId,
            {
              kind: args.kind as WorkstreamItemKind,
              title: args.title,
              ...(args.body !== undefined ? { body: args.body } : {}),
              ...(args.status !== undefined
                ? { status: args.status as WorkstreamTaskStatus | WorkstreamCheckStatus }
                : {}),
              ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
              ...(args.autoFileAfterMs !== undefined
                ? { autoFileAfterMs: args.autoFileAfterMs }
                : {}),
              ...(schedule !== undefined ? { schedule } : {}),
              author: {
                userId: caller.owner,
                displayName: caller.displayName,
                avatarUrl: caller.avatarUrl,
              },
            },
            caller.watcher,
          );
          if (!created) throw new Error(`Workstream ${args.workstreamId} not found.`);
          return created;
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const updateWorkstreamItem = defineTool({
    name: "d7_update_workstream_item",
    description: "Update an existing workstream task, check, or note.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      itemId: str({ description: "Workstream item ID." }),
      title: opt(str({ description: "Updated title." })),
      body: opt(str({ description: "Updated body." })),
      status: opt(itemStatusSchema),
      prompt: opt(nullable(str())),
      schedule: opt(nullable(scheduleInputSchema)),
    }),
    execute: (args, api) =>
      runTool(
        "d7_update_workstream_item",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const schedule =
            args.schedule === null ? null : toSchedulePatch(args.schedule ?? undefined);
          const updated = await caller.org.updateWorkstreamItem(
            args.workstreamId,
            args.itemId,
            {
              ...(args.title !== undefined ? { title: args.title } : {}),
              ...(args.body !== undefined ? { body: args.body } : {}),
              ...(args.status !== undefined
                ? { status: args.status as WorkstreamTaskStatus | WorkstreamCheckStatus }
                : {}),
              ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
              ...(args.schedule !== undefined ? { schedule: schedule ?? null } : {}),
            },
            {
              userId: caller.owner,
              displayName: caller.displayName,
              avatarUrl: caller.avatarUrl,
              isAdmin: caller.isAdmin,
            },
            caller.watcher,
          );
          if (!updated) throw new Error(`Item ${args.itemId} not found in ${args.workstreamId}.`);
          return updated;
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const deleteWorkstreamItem = defineTool({
    name: "d7_delete_workstream_item",
    description: "Delete a task, check, or note from a Dockyard 7 workstream.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      itemId: str({ description: "Workstream item ID." }),
    }),
    execute: (args, api) =>
      runTool(
        "d7_delete_workstream_item",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const deleted = await caller.org.deleteWorkstreamItem(
            args.workstreamId,
            args.itemId,
            { userId: caller.owner, isAdmin: caller.isAdmin },
            caller.watcher,
          );
          if (!deleted) throw new Error(`Item ${args.itemId} not found in ${args.workstreamId}.`);
          return deleted;
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const moveWorkstreamItems = defineTool({
    name: "d7_move_workstream_items",
    description:
      "Atomically move one or more tasks, checks, or notes from one Dockyard 7 workstream to another, preserving IDs, status, provenance, claims, and schedules.",
    replay: "unsafe",
    parameters: obj({
      sourceWorkstreamId: str({ description: "Source workstream ID." }),
      destinationWorkstreamId: str({ description: "Destination workstream ID." }),
      itemIds: arr(str(), { description: "Item IDs (tasks, checks, or notes) to move." }),
      onDependencyConflict: opt(
        union([lit("reject"), lit("clear")], {
          description:
            "How to handle cross-workstream dependsOnTaskId links: 'reject' (default) or 'clear'.",
        }),
      ),
    }),
    execute: (args, api) =>
      runTool(
        "d7_move_workstream_items",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          return invokeCatalogTool(caller, "d7_move_workstream_items", {
            sourceWorkstreamId: args.sourceWorkstreamId,
            destinationWorkstreamId: args.destinationWorkstreamId,
            itemIds: args.itemIds,
            ...(args.onDependencyConflict !== undefined
              ? { onDependencyConflict: args.onDependencyConflict }
              : {}),
          });
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const setTaskLink = defineTool({
    name: "d7_set_task_link",
    description:
      "Link two filed tasks. taskId blocks, is blocked by, or is related to otherTaskId. Set remove to unlink.",
    replay: "unsafe",
    parameters: obj({
      taskId: str(),
      otherTaskId: str(),
      relation: union([lit("blocks"), lit("blocked_by"), lit("related")]),
      remove: opt(bool()),
    }),
    execute: (args, api) =>
      runTool(
        "d7_set_task_link",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          return invokeCatalogTool(caller, "d7_set_task_link", args);
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const reorderWorkstreamTasks = defineTool({
    name: "d7_reorder_workstream_tasks",
    description:
      "Force-order open tasks in a Dockyard 7 workstream. Pass taskIds in top-to-bottom rank order, optionally with beforeTaskId, afterTaskId, or position ('top' or 'bottom').",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      taskIds: arr(str(), { description: "Open task IDs in desired top-to-bottom order." }),
      beforeTaskId: opt(str({ description: "Place taskIds immediately before this task ID." })),
      afterTaskId: opt(str({ description: "Place taskIds immediately after this task ID." })),
      position: opt(union([lit("top"), lit("bottom")], { description: "'top' or 'bottom'." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_reorder_workstream_tasks",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          return invokeCatalogTool(caller, "d7_reorder_workstream_tasks", {
            workstreamId: args.workstreamId,
            taskIds: args.taskIds,
            ...(args.beforeTaskId !== undefined ? { beforeTaskId: args.beforeTaskId } : {}),
            ...(args.afterTaskId !== undefined ? { afterTaskId: args.afterTaskId } : {}),
            ...(args.position !== undefined ? { position: args.position } : {}),
          });
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const linkWorkstreamThread = defineTool({
    name: "d7_link_workstream_thread",
    description:
      "Link this thread (or specified thread IDs) into a Dockyard 7 workstream. Pass move=true to unlink them from other workstreams.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      threadIds: opt(arr(str(), { description: "Optional thread IDs (defaults to this thread)." })),
      move: opt(bool({ description: "Also unlink them from every other workstream." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_link_workstream_thread",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const ids =
            args.threadIds && args.threadIds.length > 0 ? args.threadIds : [caller.threadId];
          let last: unknown = null;
          for (const id of ids) {
            const linked = await caller.org.linkWorkstreamThread(
              args.workstreamId,
              {
                threadId: id,
                environmentId: id === caller.threadId ? caller.environmentId : null,
                ownerUserId: caller.owner,
                ownerDisplayName: caller.displayName,
              },
              caller.viewer,
              caller.watcher,
            );
            if (!linked) {
              throw new Error(`Workstream ${args.workstreamId} not found.`);
            }
            last = linked;
            if (args.move === true) {
              const existingLinks =
                typeof caller.org.listThreadWorkstreamLinks === "function"
                  ? await caller.org.listThreadWorkstreamLinks(id)
                  : typeof caller.org.getThreadWorkstreamContext === "function"
                    ? await caller.org.getThreadWorkstreamContext(id, caller.viewer)
                    : [];
              const others = existingLinks
                .map((ws) => ws.workstreamId)
                .filter((wsId) => wsId !== args.workstreamId);
              for (const otherId of others) {
                await caller.org.unlinkWorkstreamThread(otherId, id, caller.viewer, caller.watcher);
              }
            }
          }
          return last ?? { linked: ids };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const unlinkWorkstreamThread = defineTool({
    name: "d7_unlink_workstream_thread",
    description: "Unlink a thread (defaults to this thread) from a Dockyard 7 workstream.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      threadId: opt(str({ description: "Thread ID to unlink (defaults to this thread)." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_unlink_workstream_thread",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const threadId = args.threadId?.trim() || caller.threadId;
          const result = await caller.org.unlinkWorkstreamThread(
            args.workstreamId,
            threadId,
            caller.viewer,
            caller.watcher,
          );
          if (!result) throw new Error(`Workstream ${args.workstreamId} not found.`);
          return result;
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const suggestTask = defineTool({
    name: "d7_suggest_task",
    description:
      'Suggest a follow-up task or bug discovered outside the current job into a specific workstream. Inspect existing workstreams with d7_list_workstreams first to pick one that fits the associated project; if none exists, create a project-specific workstream with d7_create_workstream (setting projectRepos; never a generic "Team Backlog").',
    replay: "unsafe",
    parameters: obj({
      title: str({ description: "Concise task title." }),
      prompt: str({ description: "Self-contained instructions for whoever picks it up." }),
      summary: opt(str({ description: "Context and why this matters." })),
      projectRepos: opt(
        arr(str(), { description: "Optional repository slugs associated with this task." }),
      ),
      workstreamId: str({
        description:
          "Target workstream ID. Inspect existing workstreams with d7_list_workstreams first, or create a project-specific one with d7_create_workstream.",
      }),
      relevantPaths: opt(arr(str(), { description: "Relevant file paths or path:line entries." })),
      autoFileAfterMs: opt(int({ minimum: 0 })),
      schedule: opt(scheduleInputSchema),
    }),
    execute: (args, api) =>
      runTool(
        "d7_suggest_task",
        args,
        async (conversationId) => {
          const workstreamId = args.workstreamId.trim();
          if (!workstreamId) {
            throw new Error(
              'workstreamId is required. Call d7_list_workstreams to find an appropriate existing workstream for the project, or create a project-specific workstream with d7_create_workstream (never a generic "Team Backlog"), then retry with its workstreamId.',
            );
          }
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const schedule = toSchedulePatch(args.schedule);
          const created = await caller.org.suggestTask({
            workstreamId,
            title: args.title,
            ...(args.summary !== undefined ? { body: args.summary } : {}),
            ...(args.projectRepos !== undefined ? { projectRepos: args.projectRepos } : {}),
            prompt: args.prompt,
            provenance: {
              sourceThreadId: caller.threadId,
              sourceEnvironmentId: caller.environmentId,
              ...(args.relevantPaths ? { relevantPaths: args.relevantPaths } : {}),
            },
            ...(schedule !== undefined ? { schedule } : {}),
            ...(args.autoFileAfterMs !== undefined
              ? { autoFileAfterMs: args.autoFileAfterMs }
              : {}),
            author: {
              userId: caller.owner,
              displayName: caller.displayName,
              avatarUrl: caller.avatarUrl,
            },
          });
          if (!created) throw new Error("Target workstream not found.");
          return created;
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const taskAction = defineTool({
    name: "d7_task_action",
    description:
      "Act on a workstream task: claim, release, complete, snooze, pause, resume, hold, unhold, or file.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      itemId: str({ description: "Task item ID." }),
      action: union([
        lit("claim"),
        lit("release"),
        lit("complete"),
        lit("snooze"),
        lit("pause"),
        lit("resume"),
        lit("hold"),
        lit("unhold"),
        lit("file"),
      ]),
      untilMs: opt(num({ description: "Epoch ms for snooze." })),
      resumeAfterMs: opt(num({ description: "Milliseconds for hold auto-resume." })),
      outcomeSummary: opt(str({ description: "Outcome summary when completing a task." })),
      threadId: opt(
        str({
          description: "Thread ID working on the task when claiming (defaults to this thread).",
        }),
      ),
      forceTakeover: opt(bool({ description: "Take over a task claimed by someone else." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_task_action",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const actor = {
            userId: caller.owner,
            displayName: caller.displayName,
            avatarUrl: caller.avatarUrl,
          };
          switch (args.action) {
            case "claim": {
              const targetThreadId = args.threadId?.trim() || caller.threadId;
              const linkedEnvironmentId =
                targetThreadId === caller.threadId ? caller.environmentId : undefined;
              const res = await caller.org.claimWorkstreamTask(
                args.workstreamId,
                args.itemId,
                actor,
                {
                  linkedThreadId: targetThreadId,
                  ...(linkedEnvironmentId !== undefined ? { linkedEnvironmentId } : {}),
                  ...(args.forceTakeover ? { forceTakeover: true } : {}),
                },
                caller.watcher,
              );
              if (!res.ok) throw new Error(res.error);
              return res;
            }
            case "release": {
              const res = await caller.org.releaseWorkstreamTask(
                args.workstreamId,
                args.itemId,
                actor,
                caller.isAdmin,
                caller.watcher,
              );
              if (!res.ok) throw new Error(res.error);
              return res;
            }
            case "complete": {
              const res = await caller.org.completeWorkstreamTask(
                args.workstreamId,
                args.itemId,
                actor,
                args.outcomeSummary !== undefined
                  ? { outcomeSummary: args.outcomeSummary }
                  : undefined,
                caller.watcher,
              );
              if (!res.ok) throw new Error(res.error);
              return res;
            }
            case "snooze": {
              const untilMs = args.untilMs ?? Date.now() + 3_600_000;
              const res = await caller.org.snoozeWorkstreamTask(
                args.workstreamId,
                args.itemId,
                untilMs,
                caller.watcher,
              );
              if (!res.ok) throw new Error(res.error);
              return res;
            }
            case "pause":
            case "resume": {
              const res = await caller.org.pauseWorkstreamTask(
                args.workstreamId,
                args.itemId,
                args.action === "pause",
                caller.watcher,
              );
              if (!res.ok) throw new Error(res.error);
              return res;
            }
            case "hold":
            case "unhold": {
              const res = await caller.org.holdPendingTaskSuggestion(
                args.workstreamId,
                args.itemId,
                caller.owner,
                {
                  paused: args.action === "hold",
                  ...(args.resumeAfterMs !== undefined
                    ? { resumeAfterMs: args.resumeAfterMs }
                    : {}),
                },
              );
              if (!res.ok) throw new Error(res.error);
              return res;
            }
            case "file": {
              const res = await caller.org.filePendingTaskSuggestion(
                args.workstreamId,
                args.itemId,
                caller.owner,
                undefined,
                caller.watcher,
              );
              if (!res.ok) throw new Error(res.error);
              return res;
            }
          }
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const listTasks = defineTool({
    name: "d7_list_tasks",
    description:
      "List active, scheduled, and ready-to-pick-up tasks across the organization or within a workstream.",
    replay: "safe",
    parameters: obj({
      workstreamId: opt(str()),
      status: opt(
        union([
          lit("ready"),
          lit("scheduled"),
          lit("claimed"),
          lit("todo"),
          lit("done"),
          lit("all"),
        ]),
      ),
    }),
    execute: (args, api) =>
      runTool(
        "d7_list_tasks",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          return caller.org.listOrgTasks(caller.owner, {
            ...(args.workstreamId !== undefined ? { workstreamId: args.workstreamId } : {}),
            ...(args.status !== undefined ? { status: args.status } : {}),
          });
        },
        { conversationId: api?.conversationId },
      ),
  });

  const listMembers = defineTool({
    name: "d7_list_members",
    description: "List members and teams in the active Dockyard 7 organization.",
    replay: "safe",
    parameters: obj({
      teamSlug: opt(str({ description: "Optional team slug filter." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_list_members",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          const [members, teams] = await Promise.all([
            caller.org.listMembers(),
            caller.org.listTeams(),
          ]);
          const filteredTeams = args.teamSlug
            ? teams.filter((team) => team.slug === args.teamSlug || team.teamId === args.teamSlug)
            : teams;
          return { orgId: caller.orgId, members, teams: filteredTeams };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const catchUp = defineTool({
    name: "d7_catch_up",
    description:
      "Concise summary of where work stands across this thread's workstreams or a specific workstream.",
    replay: "safe",
    parameters: obj({
      workstreamId: opt(str()),
      all: opt(bool({ description: "Include all active workstreams, not just this thread's." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_catch_up",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          const workstreams = await caller.org.catchUp(
            {
              workstreamId: args.workstreamId ?? null,
              threadId: args.all ? null : caller.threadId,
            },
            caller.viewer,
          );
          if (!workstreams) throw new Error("Workstream not found.");
          return { workstreams };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const mergeWorkstreams = defineTool({
    name: "d7_merge_workstreams",
    description: "Merge one or more source workstreams into a target workstream.",
    replay: "unsafe",
    parameters: obj({
      targetWorkstreamId: str({ description: "Workstream ID to keep." }),
      sourceWorkstreamIds: arr(str(), {
        description: "Source workstream IDs to fold into target.",
      }),
    }),
    execute: (args, api) =>
      runTool(
        "d7_merge_workstreams",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const merged = await caller.org.mergeWorkstreams(
            args.targetWorkstreamId,
            args.sourceWorkstreamIds,
            {
              ...caller.viewer,
              displayName: caller.displayName,
              avatarUrl: caller.avatarUrl,
            },
            caller.watcher,
          );
          if (!merged) throw new Error("Target or source workstream not found.");
          return merged;
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const updateWorkstreamParticipants = defineTool({
    name: "d7_update_workstream_participants",
    description: "Add, remove, or replace participant users and teams on a Dockyard 7 workstream.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      participantUserIds: opt(arr(str())),
      participantTeamIds: opt(arr(str())),
      addUserIds: opt(arr(str())),
      removeUserIds: opt(arr(str())),
      addTeamIds: opt(arr(str())),
      removeTeamIds: opt(arr(str())),
    }),
    execute: (args, api) =>
      runTool(
        "d7_update_workstream_participants",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          const updated = await caller.org.updateWorkstreamParticipants(
            args.workstreamId,
            {
              ...(args.participantUserIds ? { participantUserIds: args.participantUserIds } : {}),
              ...(args.participantTeamIds ? { participantTeamIds: args.participantTeamIds } : {}),
              ...(args.addUserIds ? { addUserIds: args.addUserIds } : {}),
              ...(args.removeUserIds ? { removeUserIds: args.removeUserIds } : {}),
              ...(args.addTeamIds ? { addTeamIds: args.addTeamIds } : {}),
              ...(args.removeTeamIds ? { removeTeamIds: args.removeTeamIds } : {}),
            },
            caller.watcher,
          );
          if (!updated) throw new Error(`Workstream ${args.workstreamId} not found.`);
          return { workstream: updated };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const scheduleRollout = defineTool({
    name: "d7_schedule_rollout",
    description:
      "Schedule a multi-stage sequential rollout inside a workstream so each stage activates after the previous stage completes.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Target workstream ID." }),
      stages: arr(
        obj({
          title: str(),
          prompt: str(),
          summary: opt(str()),
          scheduledAtIso: opt(str()),
          delayHoursAfterPrevious: opt(num()),
          avoidWeekends: opt(bool()),
          timezone: opt(str()),
          gateMode: opt(union([lit("none"), lit("warn_on_failing_checks")])),
        }),
        { description: "Ordered rollout stages (1-10)." },
      ),
      relevantPaths: opt(arr(str())),
    }),
    execute: (args, api) =>
      runTool(
        "d7_schedule_rollout",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          if (args.stages.length === 0 || args.stages.length > 10) {
            throw new Error("Rollout must contain between 1 and 10 stages.");
          }
          const createdStages: Array<{
            readonly index: number;
            readonly taskId: string;
            readonly title: string;
            readonly dependsOnTaskId: string | null;
            readonly scheduledAt: number | null;
            readonly delayMs: number | null;
          }> = [];
          let previousTaskId: string | null = null;

          for (let index = 0; index < args.stages.length; index++) {
            const stage = args.stages[index]!;
            const scheduledAt =
              stage.scheduledAtIso !== undefined ? Date.parse(stage.scheduledAtIso) : null;
            if (scheduledAt !== null && !Number.isFinite(scheduledAt)) {
              throw new Error(
                `Invalid scheduledAtIso on stage ${index + 1}: ${stage.scheduledAtIso}`,
              );
            }
            const delayMs =
              stage.delayHoursAfterPrevious !== undefined
                ? Math.round(stage.delayHoursAfterPrevious * 3_600_000)
                : null;
            const schedule: WorkstreamTaskSchedulePatch = previousTaskId
              ? {
                  triggerKind: "after_task",
                  dependsOnTaskId: previousTaskId,
                  ...(delayMs !== null ? { delayMs } : {}),
                  ...(stage.avoidWeekends !== undefined
                    ? { avoidWeekends: stage.avoidWeekends }
                    : {}),
                  ...(stage.timezone !== undefined ? { timezone: stage.timezone } : {}),
                  ...(stage.gateMode !== undefined ? { gateMode: stage.gateMode } : {}),
                }
              : scheduledAt !== null
                ? {
                    triggerKind: "at_time",
                    scheduledAt,
                    ...(stage.avoidWeekends !== undefined
                      ? { avoidWeekends: stage.avoidWeekends }
                      : {}),
                    ...(stage.timezone !== undefined ? { timezone: stage.timezone } : {}),
                    ...(stage.gateMode !== undefined ? { gateMode: stage.gateMode } : {}),
                  }
                : {
                    triggerKind: "immediate",
                    ...(stage.gateMode !== undefined ? { gateMode: stage.gateMode } : {}),
                  };

            const created = await caller.org.addWorkstreamItem(
              args.workstreamId,
              {
                kind: "task",
                title: stage.title,
                ...(stage.summary !== undefined ? { body: stage.summary } : {}),
                prompt: stage.prompt,
                schedule,
                provenance: {
                  sourceThreadId: caller.threadId,
                  sourceEnvironmentId: caller.environmentId,
                  ...(args.relevantPaths ? { relevantPaths: args.relevantPaths } : {}),
                },
                author: {
                  userId: caller.owner,
                  displayName: caller.displayName,
                  avatarUrl: caller.avatarUrl,
                },
              },
              caller.watcher,
            );
            if (!created) throw new Error(`Workstream ${args.workstreamId} not found.`);
            createdStages.push({
              index,
              taskId: created.item.id,
              title: created.item.title,
              dependsOnTaskId: previousTaskId,
              scheduledAt,
              delayMs,
            });
            previousTaskId = created.item.id;
          }
          return { workstreamId: args.workstreamId, stages: createdStages };
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const interest = obj({
    source: lit("workstream"),
    workstreamId: str(),
    threadIds: opt(arr(str())),
    events: opt(arr(union([lit("pr"), lit("status"), lit("lifecycle"), lit("items")]))),
  });
  const select = defineTool({
    name: "d7_select",
    description:
      "Add or remove workstream watches for this cloud thread. {} lists them. Handle current results, then end your turn.",
    replay: "safe",
    parameters: obj({ add: opt(arr(interest)), remove: opt(arr(interest)) }),
    execute: (args, api) =>
      runTool(
        "d7_select",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          if (!args.add?.length && !args.remove?.length) {
            const holds = await caller.org.workstreamWatchHoldsOf(caller.owner, caller.machineId);
            return {
              watching: holds.flatMap(({ threadId, hold }) =>
                threadId === caller.threadId ? workstreamSelection(hold) : [],
              ),
            };
          }
          requireWrite(caller);
          const results = [];
          for (const action of ["remove", "add"] as const) {
            for (const { source: _, ...entry } of args[action] ?? []) {
              results.push(
                await invokeCatalogTool(
                  caller,
                  "d7_select",
                  action === "add"
                    ? { action, ...entry }
                    : { action, workstreamId: entry.workstreamId },
                ),
              );
            }
          }
          return { results };
        },
        { conversationId: api?.conversationId },
      ),
  });

  const setWorkstreamCoordinator = defineTool({
    name: "d7_set_workstream_coordinator",
    description:
      "Assign this thread as the workstream's active coordinator (atomically replacing any previous coordinator and starting its workstream watch), or step down with active: false.",
    replay: "safe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      active: bool({ description: "True to assume the coordinator role; false to step down." }),
    }),
    execute: (args, api) =>
      runTool(
        "d7_set_workstream_coordinator",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          return invokeCatalogTool(caller, "d7_set_workstream_coordinator", {
            workstreamId: args.workstreamId,
            active: args.active,
          });
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const listWorkstreamEvents = defineTool({
    name: "d7_list_workstream_events",
    description:
      "Query the unified event log for a workstream (tasks, checks, notes, thread updates, PR changes, membership, and coordinator changes), optionally after sinceSeq.",
    replay: "safe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      sinceSeq: opt(int({ minimum: 0, description: "Return events with seq > sinceSeq." })),
      limit: opt(int({ minimum: 1, maximum: 200, description: "Max events (default 50)." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_list_workstream_events",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          const result = await caller.org.listWorkstreamEvents(args.workstreamId, caller.viewer, {
            ...(args.sinceSeq !== undefined ? { sinceSeq: args.sinceSeq } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          });
          if (!result) throw new Error(`Workstream ${args.workstreamId} not found.`);
          if (result.latestSeq > 0) {
            await caller.org
              .acknowledgeCoordinatorEvents(
                args.workstreamId,
                caller.watcher.watcher,
                result.latestSeq,
              )
              .catch(() => undefined);
          }
          return result;
        },
        { conversationId: api?.conversationId },
      ),
  });

  const saveCoordinatorState = defineTool({
    name: "d7_save_coordinator_state",
    description:
      "Save a compact running-state checkpoint for this workstream's coordinator persistent agent so another environment can take over cleanly if this machine goes offline.",
    replay: "safe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      summary: str({ description: "Concise summary of current working state and findings." }),
      currentFocus: opt(
        nullable(str({ description: "What the coordinator is actively driving." })),
      ),
      nextSteps: opt(arr(str(), { description: "Up to 10 concrete next steps." })),
      openQuestions: opt(arr(str(), { description: "Up to 10 open questions or blockers." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_save_coordinator_state",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          return invokeCatalogTool(caller, "d7_save_coordinator_state", {
            workstreamId: args.workstreamId,
            summary: args.summary,
            ...(args.currentFocus !== undefined ? { currentFocus: args.currentFocus } : {}),
            ...(args.nextSteps !== undefined ? { nextSteps: args.nextSteps } : {}),
            ...(args.openQuestions !== undefined ? { openQuestions: args.openQuestions } : {}),
          });
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const suggestCloseWorkstream = defineTool({
    name: "d7_suggest_close_workstream",
    description:
      "Suggest closing a workstream when its goal is done, rendering a clickable confirmation card for the user. Fails if any task is still incomplete or any other linked thread is still working.",
    replay: "safe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      summary: opt(str({ description: "Optional concise summary of what was accomplished." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_suggest_close_workstream",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          return invokeCatalogTool(caller, "d7_suggest_close_workstream", {
            workstreamId: args.workstreamId,
            ...(args.summary !== undefined ? { summary: args.summary } : {}),
          });
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const listProjects = defineTool({
    name: "d7_list_projects",
    description:
      "List organization cloud projects, their canonical repositories, shared scripts, and bound machine checkouts.",
    replay: "safe",
    parameters: obj({
      includeArchived: opt(bool({ description: "Include archived cloud projects." })),
    }),
    execute: (args, api) =>
      runTool(
        "d7_list_projects",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          return invokeCatalogTool(
            caller,
            "d7_list_projects",
            args.includeArchived !== undefined ? { includeArchived: args.includeArchived } : {},
          );
        },
        { conversationId: api?.conversationId },
      ),
  });

  const getProject = defineTool({
    name: "d7_get_project",
    description:
      "Read one organization cloud project by id, including its bound machine checkouts.",
    replay: "safe",
    parameters: obj({
      projectId: str({ description: "Cloud project ID." }),
    }),
    execute: (args, api) =>
      runTool(
        "d7_get_project",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          return invokeCatalogTool(caller, "d7_get_project", { projectId: args.projectId });
        },
        { conversationId: api?.conversationId },
      ),
  });

  const createProject = defineTool({
    name: "d7_create_project",
    description:
      "Create an organization cloud project (or return the existing active project for the same canonical repository).",
    replay: "unsafe",
    parameters: obj({
      title: str({ description: "Project title." }),
      description: opt(str()),
      repoFullName: opt(str({ description: "Repository slug, e.g. owner/repo." })),
      remoteUrl: opt(str({ description: "Git remote URL for cloning." })),
      defaultBranch: opt(str()),
    }),
    execute: (args, api) =>
      runTool(
        "d7_create_project",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          return invokeCatalogTool(caller, "d7_create_project", {
            title: args.title,
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.repoFullName !== undefined ? { repoFullName: args.repoFullName } : {}),
            ...(args.remoteUrl !== undefined ? { remoteUrl: args.remoteUrl } : {}),
            ...(args.defaultBranch !== undefined ? { defaultBranch: args.defaultBranch } : {}),
          });
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  const updateProject = defineTool({
    name: "d7_update_project",
    description:
      "Update an organization cloud project's shared title, description, repo metadata, or archive state.",
    replay: "unsafe",
    parameters: obj({
      projectId: str({ description: "Cloud project ID." }),
      title: opt(str()),
      description: opt(str()),
      repoFullName: opt(nullable(str())),
      remoteUrl: opt(nullable(str())),
      defaultBranch: opt(nullable(str())),
      archived: opt(bool()),
    }),
    execute: (args, api) =>
      runTool(
        "d7_update_project",
        args,
        async (conversationId) => {
          const caller = await resolveOrgCaller(host, conversationId);
          requireWrite(caller);
          return invokeCatalogTool(caller, "d7_update_project", {
            projectId: args.projectId,
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.repoFullName !== undefined ? { repoFullName: args.repoFullName } : {}),
            ...(args.remoteUrl !== undefined ? { remoteUrl: args.remoteUrl } : {}),
            ...(args.defaultBranch !== undefined ? { defaultBranch: args.defaultBranch } : {}),
            ...(args.archived !== undefined ? { archived: args.archived } : {}),
          });
        },
        { conversationId: api?.conversationId, mutating: true },
      ),
  });

  return {
    name: "d7-cloud-workstreams",
    tools: [
      listWorkstreams,
      createWorkstream,
      getWorkstream,
      updateWorkstream,
      deleteWorkstream,
      addWorkstreamItem,
      updateWorkstreamItem,
      moveWorkstreamItems,
      setTaskLink,
      reorderWorkstreamTasks,
      deleteWorkstreamItem,
      linkWorkstreamThread,
      unlinkWorkstreamThread,
      suggestTask,
      taskAction,
      listTasks,
      listMembers,
      catchUp,
      mergeWorkstreams,
      updateWorkstreamParticipants,
      scheduleRollout,
      select,
      setWorkstreamCoordinator,
      listWorkstreamEvents,
      saveCoordinatorState,
      suggestCloseWorkstream,
      listProjects,
      getProject,
      createProject,
      updateProject,
    ],
    sections: [
      () =>
        [
          "You are running inside Dockyard Cloud (a Cloudflare Durable Object with a persistent Linux 7.4 + CladeFS environment), independently of the user's desktop app.",
          "You have full access to Dockyard 7 workstream, coordinator, project & team tools (`d7_list_workstreams`, `d7_create_workstream`, `d7_get_workstream`, `d7_update_workstream`, `d7_delete_workstream`, `d7_add_workstream_item`, `d7_update_workstream_item`, `d7_move_workstream_items`, `d7_reorder_workstream_tasks`, `d7_delete_workstream_item`, `d7_link_workstream_thread`, `d7_unlink_workstream_thread`, `d7_suggest_task`, `d7_suggest_close_workstream`, `d7_task_action`, `d7_list_tasks`, `d7_list_members`, `d7_catch_up`, `d7_merge_workstreams`, `d7_update_workstream_participants`, `d7_schedule_rollout`, `d7_select`, `d7_set_workstream_coordinator`, `d7_list_workstream_events`, `d7_save_coordinator_state`, `d7_list_projects`, `d7_get_project`, `d7_create_project`, `d7_update_project`).",
          "When acting as a workstream coordinator, call `d7_select`, `d7_list_workstream_events`, and `d7_save_coordinator_state` so Dockyard wakes this cloud thread on changes and preserves your checkpoint across handoffs; do not poll in loops.",
        ].join("\n"),
    ],
  };
}
