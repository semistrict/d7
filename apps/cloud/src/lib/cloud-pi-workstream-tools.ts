import { TRANSACT_TOOL_NAME, type ThreadToolContext } from "@t3tools/contracts/dockyardProtocol";
import { obj, str } from "@earendil-works/pi-schema";
import { orgStub, userProfileStub, type AppEnv } from "../env.ts";
import { callThreadTool, transactTool } from "../transact/tools.ts";
import type { Watcher } from "../workstreams/workstreamWatches.ts";
import { defineTool, type Extension } from "./cloud-pi-tool.ts";
import { hasDockyardPermission } from "./permissions.ts";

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

const MAX_OUTPUT_CHARS = 24_000;

function formatJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n... [truncated ${text.length - MAX_OUTPUT_CHARS} chars]`;
}

/** Gives cloud threads the same tool over Dockyard 7 that machines fetch. */
export function createCloudPiWorkstreamExtension(host: CloudPiWorkstreamHost): Extension {
  const transact = async (code: string, conversationId: string | undefined) => {
    const caller = await resolveCloudWorkstreamOrgCaller(host, conversationId);
    const context: ThreadToolContext = {
      threads: [{ threadId: caller.threadId, environmentId: caller.environmentId }],
      ...(host.canMutate && !host.canMutate(conversationId)
        ? { limit: { to: "reads", reason: "This thread is in plan or read-only mode." } }
        : {}),
    };
    const response = await callThreadTool(
      caller.org,
      {
        userId: caller.owner,
        login: caller.login,
        displayName: caller.displayName,
        avatarUrl: caller.avatarUrl,
        isAdmin: caller.isAdmin,
        canWrite: caller.canWrite,
        machineId: caller.machineId,
        environmentId: caller.environmentId,
        threadId: caller.threadId,
      },
      { name: TRANSACT_TOOL_NAME, arguments: { code }, context },
    );
    const { machine: _, ...reply } = (await response.json()) as Record<string, unknown>;
    if (!response.ok) throw new Error(String(reply.error));
    return reply;
  };

  return {
    name: "d7-cloud-workstreams",
    tools: [
      defineTool({
        name: TRANSACT_TOOL_NAME,
        description: transactTool.description,
        replay: "unsafe",
        parameters: obj({
          code: str({
            description: transactTool.inputSchema.properties.code?.description as string,
          }),
        }),
        async execute(args, api) {
          const call = {
            conversationId: String(api.conversationId),
            name: TRANSACT_TOOL_NAME,
            input: JSON.stringify(args),
          };
          host.onToolStart?.(call);
          try {
            const text = formatJson(await transact(args.code, call.conversationId));
            host.onToolEnd?.({ ...call, output: text, isError: false });
            return { output: [{ type: "text", text }] };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            host.onToolEnd?.({ ...call, output: message, isError: true });
            return { output: [{ type: "text", text: `Error: ${message}` }], isError: true };
          }
        },
      }),
    ],
    sections: [
      () =>
        [
          "You are running inside Dockyard Cloud (a Cloudflare Durable Object with a persistent Linux 7.4 + CladeFS environment), independently of the user's desktop app.",
          `\`${TRANSACT_TOOL_NAME}\` reads and changes everything in Dockyard 7: workstreams, tasks, threads, coordinators, projects, memories and reviews.`,
          "When acting as a workstream coordinator, use its `d7.workstreams.watch`, `events` and `saveCoordinatorState` so Dockyard wakes this cloud thread on changes and preserves your checkpoint across handoffs; do not poll in loops.",
        ].join("\n"),
    ],
  };
}
