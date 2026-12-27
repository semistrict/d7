import { orgRegistryStub, orgStub, userProfileStub, type AppEnv } from "../env.ts";

export type Destination = { orgId: string; owner: string };
export type Address = { threadId: string; environmentId?: string };

export async function permits(
  env: AppEnv,
  destination: Destination,
  threadId: string,
  environmentId: string,
) {
  const { orgId, owner } = destination;
  const org = orgStub(env, orgId);
  const [member, record, access] = await Promise.all([
    org.getActiveMemberAccess(owner),
    orgRegistryStub(env).getOrg(orgId),
    org.getThreadAccess(threadId, owner, true),
  ]);
  if (!record || !member?.isAdmin) return null;
  if (access && access.ownerUserId !== owner) return null;
  if (record.isPersonal) return record.ownerUserId === owner ? record.slug : null;
  if (access?.environmentId && access.environmentId !== environmentId) return null;
  // A private access record can outlive a share. Only active workstreams still grant scope.
  if (!access || access.accessMode === "private" || !access.environmentId) {
    const workstream = await org.workstreamThreadsOf(owner);
    if (
      !workstream.some((item) => item.threadId === threadId && item.environmentId === environmentId)
    )
      return null;
  }
  return record.slug;
}

export async function resolveTarget(env: AppEnv, destination: Destination, address: Address) {
  const machines = await userProfileStub(env, destination.owner).machineList();
  let current = address;
  for (let hop = 0; hop < 8; hop++) {
    const { threadId, environmentId } = current;
    const matches = (
      await Promise.all(
        machines.map(async ({ id }) => {
          const location = await env.MACHINE_DO.getByName(id).integrationLocation(
            destination.owner,
            threadId,
            environmentId,
          );
          return location && { ...location, machineId: id };
        }),
      )
    ).filter((m) => m !== null);
    if (!matches.length) return 404;
    const first = matches[0]!;
    if (
      matches.length > 1 &&
      !matches.every(
        (m) => m.environmentId === first.environmentId && m.threadId === first.threadId,
      )
    )
      return 409;
    if (matches.filter((m) => !m.moved).length > 1) return 409;
    const slug = await permits(env, destination, threadId, environmentId ?? first.environmentId);
    if (!slug) return 403;
    if (!first.moved)
      return {
        slug,
        target: {
          machineId: first.machineId,
          environmentId: first.environmentId,
          threadId,
          activeRunId: first.activeRunId,
        },
      };
    current = { environmentId: first.environmentId, threadId: first.threadId };
  }
  return 409;
}
