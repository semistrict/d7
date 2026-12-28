import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { arr, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type {
  WorkstreamCheckStatus,
  WorkstreamItemKind,
  WorkstreamStatus,
  WorkstreamTaskStatus,
} from "@t3tools/contracts/workstreams";
import { orgStub, userProfileStub, type AppEnv } from "../env.ts";
import { callThreadTool } from "../workstreams/threadTools.ts";
import type { Watcher } from "../workstreams/workstreamWatches.ts";

export interface CloudPiWorkstreamHost {
  readonly env: AppEnv;
  readonly getMachineInfo: () => {
    readonly owner: string;
    readonly environmentId: string;
    readonly machineId: string;
  } | null;
  readonly getActiveThreadId: () => string | null;
  readonly onToolStart?: (call: { readonly name: string; readonly input: string }) => void;
  readonly onToolEnd?: (call: {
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
  readonly environmentId: string;
  readonly machineId: string;
  readonly threadId: string;
  readonly viewer: { readonly userId: string; readonly userLogin: string; readonly canWrite: true };
  readonly watcher: Watcher;
}

async function resolveOrgCaller(
  host: CloudPiWorkstreamHost,
  requestedOrgId?: string,
): Promise<ResolvedOrgCaller> {
  const info = host.getMachineInfo();
  if (!info) {
    throw new Error("Cloud environment is not enrolled with a Dockyard 7 account.");
  }
  const threadId = host.getActiveThreadId() ?? `cloud-thread-${info.environmentId}`;
  const profileStub = userProfileStub(host.env, info.owner);
  const [profile, cachedOrgs, activeOrgId] = await Promise.all([
    profileStub.getProfile().catch(() => null),
    profileStub.listCachedOrgs().catch(() => []),
    profileStub.getActiveOrgId().catch(() => null),
  ]);
  const orgId =
    requestedOrgId?.trim() ||
    activeOrgId ||
    cachedOrgs.find((org) => !org.isPersonal)?.orgId ||
    cachedOrgs[0]?.orgId ||
    null;
  if (!orgId) {
    throw new Error("No Dockyard 7 organization is linked to this account.");
  }
  const login = profile?.login?.trim() || info.owner;
  const displayName = profile?.displayName?.trim() || login;
  const avatarUrl = profile?.avatarUrl ?? null;
  const org = orgStub(host.env, orgId);
  return {
    orgId,
    org,
    owner: info.owner,
    login,
    displayName,
    avatarUrl,
    environmentId: info.environmentId,
    machineId: info.machineId,
    threadId,
    viewer: { userId: info.owner, userLogin: login, canWrite: true },
    watcher: {
      owner: info.owner,
      login,
      machine: info.machineId,
      watcher: threadId,
    },
  };
}

function formatJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (text.length <= 24_000) return text;
  return `${text.slice(0, 24_000)}\n... [truncated ${text.length - 24_000} chars]`;
}

/**
 * Registers Dockyard 7 workstream tools (`d7_list_workstreams`, `d7_get_workstream`,
 * `d7_update_workstream`, `d7_add_workstream_item`, `d7_update_workstream_item`,
 * `d7_link_workstream_thread`, `d7_watch_workstream`, `d7_unwatch_workstream`,
 * `d7_thread_tool`) directly against `OrgDO` inside Cloudflare Workers so cloud threads
 * and workstream minders participate natively in Dockyard 7 workstreams.
 */
export function createCloudPiWorkstreamExtension(host: CloudPiWorkstreamHost): Extension {
  const runTool = async <T>(
    name: string,
    args: unknown,
    fn: () => Promise<T>,
  ): Promise<{ content: [{ type: "text"; text: string }]; isError?: boolean }> => {
    const inputSummary = JSON.stringify(args);
    host.onToolStart?.({ name, input: inputSummary });
    try {
      const result = await fn();
      const text = formatJson(result);
      host.onToolEnd?.({ name, input: inputSummary, output: text, isError: false });
      return { content: [{ type: "text", text }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      host.onToolEnd?.({ name, input: inputSummary, output: message, isError: true });
      return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
    }
  };

  const listWorkstreams = defineTool({
    name: "d7_list_workstreams",
    description: "List Dockyard 7 workstreams in the user's organization.",
    replay: "safe",
    parameters: obj({
      teamSlug: opt(str({ description: "Optional team slug filter." })),
    }),
    execute: (args) =>
      runTool("d7_list_workstreams", args, async () => {
        const caller = await resolveOrgCaller(host);
        const workstreams = await caller.org.listWorkstreams(args.teamSlug ?? null);
        return { orgId: caller.orgId, workstreams };
      }),
  });

  const getWorkstream = defineTool({
    name: "d7_get_workstream",
    description:
      "Read a Dockyard 7 workstream: its goal, tasks, checks, notes, and every linked thread's status, recap, and pull requests.",
    replay: "safe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID (e.g. ws_...)." }),
    }),
    execute: (args) =>
      runTool("d7_get_workstream", args, async () => {
        const caller = await resolveOrgCaller(host);
        const detail = await caller.org.getWorkstream(
          args.workstreamId,
          caller.viewer,
          caller.watcher,
        );
        if (!detail) throw new Error(`Workstream ${args.workstreamId} not found.`);
        return detail;
      }),
  });

  const updateWorkstream = defineTool({
    name: "d7_update_workstream",
    description: "Update a workstream's title, goal, or status.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      title: opt(str({ description: "Updated title." })),
      goal: opt(str({ description: "Updated goal." })),
      status: opt(union([lit("active"), lit("paused"), lit("completed"), lit("archived")])),
    }),
    execute: (args) =>
      runTool("d7_update_workstream", args, async () => {
        const caller = await resolveOrgCaller(host);
        const updated = await caller.org.updateWorkstream(
          args.workstreamId,
          {
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.goal !== undefined ? { goal: args.goal } : {}),
            ...(args.status !== undefined ? { status: args.status as WorkstreamStatus } : {}),
          },
          caller.watcher,
        );
        if (!updated) throw new Error(`Workstream ${args.workstreamId} not found.`);
        return updated;
      }),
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
      status: opt(
        union([
          lit("ready"),
          lit("in_progress"),
          lit("blocked"),
          lit("done"),
          lit("pending"),
          lit("passing"),
          lit("failing"),
        ]),
      ),
    }),
    execute: (args) =>
      runTool("d7_add_workstream_item", args, async () => {
        const caller = await resolveOrgCaller(host);
        const created = await caller.org.addWorkstreamItem(
          args.workstreamId,
          {
            kind: args.kind as WorkstreamItemKind,
            title: args.title,
            ...(args.body !== undefined ? { body: args.body } : {}),
            ...(args.status !== undefined
              ? { status: args.status as WorkstreamTaskStatus | WorkstreamCheckStatus }
              : {}),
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
      }),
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
      status: opt(
        union([
          lit("ready"),
          lit("in_progress"),
          lit("blocked"),
          lit("done"),
          lit("pending"),
          lit("passing"),
          lit("failing"),
        ]),
      ),
    }),
    execute: (args) =>
      runTool("d7_update_workstream_item", args, async () => {
        const caller = await resolveOrgCaller(host);
        const updated = await caller.org.updateWorkstreamItem(
          args.workstreamId,
          args.itemId,
          {
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.body !== undefined ? { body: args.body } : {}),
            ...(args.status !== undefined
              ? { status: args.status as WorkstreamTaskStatus | WorkstreamCheckStatus }
              : {}),
          },
          {
            userId: caller.owner,
            displayName: caller.displayName,
            avatarUrl: caller.avatarUrl,
          },
          caller.watcher,
        );
        if (!updated) throw new Error(`Item ${args.itemId} not found in ${args.workstreamId}.`);
        return updated;
      }),
  });

  const linkWorkstreamThread = defineTool({
    name: "d7_link_workstream_thread",
    description: "Link this thread (or specified thread IDs) into a Dockyard 7 workstream.",
    replay: "unsafe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID." }),
      threadIds: opt(arr(str(), { description: "Optional thread IDs (defaults to this thread)." })),
    }),
    execute: (args) =>
      runTool("d7_link_workstream_thread", args, async () => {
        const caller = await resolveOrgCaller(host);
        const ids =
          args.threadIds && args.threadIds.length > 0 ? args.threadIds : [caller.threadId];
        let last: unknown = null;
        for (const id of ids) {
          last = await caller.org.linkWorkstreamThread(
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
        }
        return last ?? { linked: ids };
      }),
  });

  const watchWorkstream = defineTool({
    name: "d7_watch_workstream",
    description:
      "Subscribe this cloud thread to wake automatically on workstream changes (tasks, checks, notes, thread updates, PRs, blockers). Act on the returned snapshot now, then end your turn.",
    replay: "safe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID to watch." }),
    }),
    execute: (args) =>
      runTool("d7_watch_workstream", args, async () => {
        const caller = await resolveOrgCaller(host);
        const res = await callThreadTool(caller.org, caller.watcher, {
          name: "d7_watch_workstream",
          arguments: { workstreamId: args.workstreamId },
        });
        const data = (await res.json().catch(() => null)) as unknown;
        if (!res.ok) {
          throw new Error(
            (data as { error?: string } | null)?.error ?? `Watch failed (${res.status})`,
          );
        }
        return data;
      }),
  });

  const unwatchWorkstream = defineTool({
    name: "d7_unwatch_workstream",
    description: "Stop this cloud thread's workstream watch.",
    replay: "safe",
    parameters: obj({
      workstreamId: str({ description: "Workstream ID to unwatch." }),
    }),
    execute: (args) =>
      runTool("d7_unwatch_workstream", args, async () => {
        const caller = await resolveOrgCaller(host);
        const res = await callThreadTool(caller.org, caller.watcher, {
          name: "d7_unwatch_workstream",
          arguments: { workstreamId: args.workstreamId },
        });
        const data = (await res.json().catch(() => null)) as unknown;
        if (!res.ok) {
          throw new Error(
            (data as { error?: string } | null)?.error ?? `Unwatch failed (${res.status})`,
          );
        }
        return data;
      }),
  });

  return defineExtension({
    name: "d7-cloud-workstreams",
    tools: [
      listWorkstreams,
      getWorkstream,
      updateWorkstream,
      addWorkstreamItem,
      updateWorkstreamItem,
      linkWorkstreamThread,
      watchWorkstream,
      unwatchWorkstream,
    ],
    systemPrompt: () => [
      section(
        "dockyard-workstreams",
        [
          "You are running inside Dockyard Cloud (a Cloudflare Durable Object with a persistent Linux 7.4 + CladeFS environment), independently of the user's desktop app.",
          "You have direct access to Dockyard 7 workstream tools (`d7_list_workstreams`, `d7_get_workstream`, `d7_update_workstream`, `d7_add_workstream_item`, `d7_update_workstream_item`, `d7_link_workstream_thread`, `d7_watch_workstream`, `d7_unwatch_workstream`).",
          "When acting as a workstream minder or coordinator, call `d7_watch_workstream` so Dockyard automatically wakes this cloud thread whenever linked threads, tasks, checks, or PRs change — do not poll in loops.",
        ].join("\n"),
      ),
    ],
  });
}
