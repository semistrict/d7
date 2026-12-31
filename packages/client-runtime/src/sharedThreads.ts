import {
  cloudProjectRepoInfoFromIdentity,
  normalizeCloudProjectRepoKey,
  type CloudProject,
} from "@t3tools/contracts/cloudProjects";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { normalizeProjectFaviconDataUrl } from "@t3tools/shared/projectFavicon";
import type { LocalProjectLike } from "./cloudProjects.ts";
import type { ThreadAccessRole } from "./workstreams.ts";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { GuestShareListResult } from "@t3tools/contracts/guestShare";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, type M } from "gt-i18n";

import { toServerClock } from "./clock.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { formatExpiresInLabel } from "./relativeTime.ts";

type GuestShare = GuestShareListResult["shares"][number];

/** A thread with a guest link that still works. */
export interface SharedThread extends GuestShare {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly canStop: boolean;
}

/** A connected environment whose shared threads couldn't be read. */
export interface UnreadSharedThreads {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly error: unknown;
  readonly retrying: boolean;
}

export interface SharedThreads {
  readonly threads: ReadonlyArray<SharedThread>;
  readonly unread: ReadonlyArray<UnreadSharedThreads>;
}

/** By this client's clock, so environments compare. Older ones don't say, and go last. */
const linkEndMs = ({ environmentId, expiresAt }: SharedThread) =>
  expiresAt === undefined ? 0 : Date.parse(expiresAt) - toServerClock(environmentId, 0);

/**
 * The shared threads of several environments as one list, the newest link first. Environments that
 * are off, offline, too old to list them or closed to this client are left out.
 */
export function createSharedThreadsAtom(input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly guestShares: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {};
  }) => Atom.Atom<AsyncResult.AsyncResult<GuestShareListResult, unknown>>;
}): (environmentIds: ReadonlyArray<EnvironmentId>) => Atom.Atom<SharedThreads> {
  const family = Atom.family((ids: string) =>
    Atom.make((get): SharedThreads => {
      const presentations = get(input.presentationsAtom);
      const threads: SharedThread[] = [];
      const unread: UnreadSharedThreads[] = [];
      for (const environmentId of JSON.parse(ids) as ReadonlyArray<EnvironmentId>) {
        const presentation = presentations.get(environmentId);
        if (
          presentation === undefined ||
          !presentation.entry.enabled ||
          presentation.connection.phase !== "connected" ||
          presentation.serverConfig?.environment.capabilities.guestShareList !== true
        ) {
          continue;
        }
        const session = AsyncResult.getOrElse(
          get(input.sessionStateAtom(environmentId)),
          () => null,
        );
        if (session === null || !sessionGrantsScope(session, AuthOrchestrationReadScope)) continue;
        const { label } = presentation.entry.target;
        const result = get(input.guestShares({ environmentId, input: {} }));
        if (result._tag === "Failure") {
          unread.push({
            environmentId,
            label,
            error: Cause.squash(result.cause),
            retrying: result.waiting,
          });
          continue;
        }
        const canStop = sessionGrantsScope(session, AuthOrchestrationOperateScope);
        for (const share of AsyncResult.getOrElse(result, () => null)?.shares ?? []) {
          threads.push({
            ...share,
            key: `${environmentId}:${share.threadId}`,
            environmentId,
            environmentLabel: label,
            canStop,
          });
        }
      }
      threads.sort((left, right) => linkEndMs(right) - linkEndMs(left));
      return { threads, unread };
    }).pipe(Atom.withLabel(`client:shared-threads:${ids}`)),
  );
  return (environmentIds) => family(JSON.stringify(environmentIds));
}

/** Who the link is with. */
export const guestLinkStatus = (guestName: string | null, resolve: M = mSource): string =>
  guestName === null
    ? resolve(msg("Guest link active"))
    : resolve(msg`${{ guestName }} is a guest`);

/** When the link ends, to the minute, or null where the environment doesn't say. */
export function guestLinkEnd(
  environmentId: EnvironmentId,
  expiresAt: string | undefined,
  nowMs: number,
  resolve: M = mSource,
): string | null {
  if (expiresAt === undefined) return null;
  const minute = 60_000;
  const endMs = Date.parse(expiresAt);
  const minutesLeft = Math.ceil((endMs - toServerClock(environmentId, nowMs)) / minute);
  return formatExpiresInLabel(expiresAt, endMs - minutesLeft * minute, resolve);
}

/** The one line under a shared thread's title. */
export function sharedThreadLine(
  thread: SharedThread,
  /** Set while the list covers several environments. */
  named: boolean,
  nowMs: number,
  resolve: M = mSource,
): string {
  const status =
    guestLinkEnd(thread.environmentId, thread.expiresAt, nowMs, resolve) ??
    guestLinkStatus(thread.guestName, resolve);
  return named ? `${thread.environmentLabel} · ${status}` : status;
}

/** What a tap on a shared thread shows under its title. */
export function sharedThreadDetails(
  thread: SharedThread,
  nowMs: number,
  resolve: M = mSource,
): string {
  const end = guestLinkEnd(thread.environmentId, thread.expiresAt, nowMs, resolve);
  return [guestLinkStatus(thread.guestName, resolve), thread.environmentLabel, end]
    .filter((part) => part !== null)
    .join("\n");
}

export interface SharedThreadLike {
  readonly threadId: string;
  readonly environmentId: string | null;
  readonly title?: string | null;
  readonly ownerUserId: string | null;
  readonly ownerDisplayName: string | null;
  readonly myRole: ThreadAccessRole;
  readonly projectId?: string | null;
  readonly cloudProjectId?: string | null;
  readonly projectTitle?: string | null;
  readonly projectRepoKey?: string | null;
  readonly projectIcon?: ProjectIconOverride | null;
  readonly projectFaviconDataUrl?: string | null;
  readonly linkedWorkstreams?: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}

export interface LocalSharedThreadProjectLike extends LocalProjectLike {
  readonly projectIcon?: ProjectIconOverride | null | undefined;
}

export interface ResolvedSharedThreadProject<TLocal extends LocalSharedThreadProjectLike> {
  readonly cloudProject: CloudProject | null;
  readonly localProject: TLocal | null;
  readonly projectId: string | null;
  readonly cloudProjectId: string | null;
  readonly projectTitle: string | null;
  readonly projectRepoKey: string | null;
  readonly projectIcon: ProjectIconOverride | null;
  readonly projectFaviconDataUrl: string | null;
}

export interface SharedThreadProjectLookup<TLocal extends LocalSharedThreadProjectLike> {
  readonly resolve: (thread: SharedThreadLike) => ResolvedSharedThreadProject<TLocal>;
}

export function isOwnSharedThread(
  thread: Pick<SharedThreadLike, "ownerUserId" | "myRole">,
  selfUserId: string | null,
): boolean {
  if (thread.myRole === "owner") return true;
  return selfUserId !== null && thread.ownerUserId === selfUserId;
}

function checkoutKey(environmentId: string, projectId: string): string {
  return `${environmentId}\0${projectId}`;
}

export function createSharedThreadProjectLookup<TLocal extends LocalSharedThreadProjectLike>(
  cloudProjects: ReadonlyArray<CloudProject>,
  localProjects: ReadonlyArray<TLocal>,
): SharedThreadProjectLookup<TLocal> {
  const cloudById = new Map<string, CloudProject>();
  const cloudByCheckout = new Map<string, CloudProject>();
  const cloudByRepoKey = new Map<string, CloudProject>();

  for (const project of cloudProjects) {
    cloudById.set(project.id, project);
    for (const checkout of project.checkouts) {
      cloudByCheckout.set(checkoutKey(checkout.environmentId, checkout.localProjectId), project);
    }
    if (project.archivedAt === null && project.repoCanonicalKey) {
      const normalized = normalizeCloudProjectRepoKey(project.repoCanonicalKey);
      if (normalized && !cloudByRepoKey.has(normalized)) {
        cloudByRepoKey.set(normalized, project);
      }
    }
  }

  const localByCheckout = new Map<string, TLocal>();
  const localByRepoKey = new Map<string, TLocal>();
  for (const local of localProjects) {
    localByCheckout.set(checkoutKey(local.environmentId, local.id), local);
    if (local.archivedAt == null && !local.isScratch) {
      const repoKey = cloudProjectRepoInfoFromIdentity(local.repositoryIdentity).repoCanonicalKey;
      if (repoKey && !localByRepoKey.has(repoKey)) {
        localByRepoKey.set(repoKey, local);
      }
    }
  }

  return {
    resolve(thread) {
      const threadProjectId = thread.projectId?.trim() || null;
      const threadRepoKey = normalizeCloudProjectRepoKey(thread.projectRepoKey);

      const cloudProject =
        (thread.cloudProjectId ? (cloudById.get(thread.cloudProjectId) ?? null) : null) ??
        (thread.environmentId && threadProjectId
          ? (cloudByCheckout.get(checkoutKey(thread.environmentId, threadProjectId)) ?? null)
          : null) ??
        (threadRepoKey ? (cloudByRepoKey.get(threadRepoKey) ?? null) : null);

      const resolvedRepoKey =
        threadRepoKey ?? normalizeCloudProjectRepoKey(cloudProject?.repoCanonicalKey) ?? null;

      const localProject =
        (thread.environmentId && threadProjectId
          ? (localByCheckout.get(checkoutKey(thread.environmentId, threadProjectId)) ?? null)
          : null) ?? (resolvedRepoKey ? (localByRepoKey.get(resolvedRepoKey) ?? null) : null);

      const finalRepoKey =
        resolvedRepoKey ??
        (localProject
          ? cloudProjectRepoInfoFromIdentity(localProject.repositoryIdentity).repoCanonicalKey
          : null);

      const projectTitle =
        thread.projectTitle?.trim() ||
        cloudProject?.title?.trim() ||
        localProject?.title?.trim() ||
        null;

      const projectIcon =
        thread.projectIcon ?? cloudProject?.projectIcon ?? localProject?.projectIcon ?? null;

      const projectFaviconDataUrl =
        normalizeProjectFaviconDataUrl(thread.projectFaviconDataUrl) ??
        normalizeProjectFaviconDataUrl(cloudProject?.faviconDataUrl) ??
        null;

      return {
        cloudProject,
        localProject,
        projectId: threadProjectId,
        cloudProjectId: thread.cloudProjectId ?? cloudProject?.id ?? null,
        projectTitle,
        projectRepoKey: finalRepoKey,
        projectIcon,
        projectFaviconDataUrl,
      };
    },
  };
}

export function filterSharedThreads<
  TThread extends SharedThreadLike,
  TLocal extends LocalSharedThreadProjectLike,
>(
  threads: ReadonlyArray<TThread>,
  options: {
    readonly selfUserId?: string | null | undefined;
    readonly lookup: SharedThreadProjectLookup<TLocal>;
    readonly scopedProjects?: ReadonlyArray<TLocal> | undefined;
    readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
    readonly cloudProjects?: ReadonlyArray<CloudProject> | undefined;
    readonly excludedEnvironmentIds?: ReadonlySet<string> | undefined;
    readonly searchQuery?: string | undefined;
  },
): ReadonlyArray<TThread> {
  const {
    selfUserId,
    lookup,
    scopedProjects,
    scopedProjectKeys = null,
    cloudProjects = [],
    excludedEnvironmentIds,
    searchQuery,
  } = options;

  const hasProjectFilter =
    scopedProjectKeys !== null || (scopedProjects !== undefined && scopedProjects.length > 0);
  const scopedRepoKeys = new Set<string>();
  const scopedCloudProjectIds = new Set<string>();
  const directScopedKeys = new Set<string>(scopedProjectKeys ?? []);

  if (hasProjectFilter && scopedProjects) {
    const cloudByCheckout = new Map<string, CloudProject>();
    const cloudByRepoKey = new Map<string, CloudProject>();
    for (const project of cloudProjects) {
      for (const checkout of project.checkouts) {
        cloudByCheckout.set(checkoutKey(checkout.environmentId, checkout.localProjectId), project);
      }
      if (project.archivedAt === null && project.repoCanonicalKey) {
        const normalized = normalizeCloudProjectRepoKey(project.repoCanonicalKey);
        if (normalized && !cloudByRepoKey.has(normalized)) {
          cloudByRepoKey.set(normalized, project);
        }
      }
    }
    for (const project of scopedProjects) {
      directScopedKeys.add(`${project.environmentId}:${project.id}`);
      const repoKey = cloudProjectRepoInfoFromIdentity(project.repositoryIdentity).repoCanonicalKey;
      if (repoKey) scopedRepoKeys.add(repoKey);
      const matchedCloud =
        cloudByCheckout.get(checkoutKey(project.environmentId, project.id)) ??
        (repoKey ? cloudByRepoKey.get(repoKey) : undefined);
      if (matchedCloud) {
        scopedCloudProjectIds.add(matchedCloud.id);
        const cloudRepoKey = normalizeCloudProjectRepoKey(matchedCloud.repoCanonicalKey);
        if (cloudRepoKey) scopedRepoKeys.add(cloudRepoKey);
      }
    }
  }

  const hasEnvFilter = excludedEnvironmentIds !== undefined && excludedEnvironmentIds.size > 0;
  const tokens = (searchQuery ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);

  return threads.filter((thread) => {
    if (selfUserId !== undefined && isOwnSharedThread(thread, selfUserId)) {
      return false;
    }
    if (
      hasEnvFilter &&
      thread.environmentId !== null &&
      excludedEnvironmentIds.has(thread.environmentId)
    ) {
      return false;
    }
    const resolved = lookup.resolve(thread);
    if (hasProjectFilter) {
      const matchesDirect =
        thread.environmentId !== null &&
        resolved.projectId !== null &&
        directScopedKeys.has(`${thread.environmentId}:${resolved.projectId}`);
      const matchesCloudId =
        resolved.cloudProjectId !== null && scopedCloudProjectIds.has(resolved.cloudProjectId);
      const matchesRepo =
        resolved.projectRepoKey !== null && scopedRepoKeys.has(resolved.projectRepoKey);
      if (!matchesDirect && !matchesCloudId && !matchesRepo) {
        return false;
      }
    }
    if (tokens.length === 0) {
      return true;
    }
    const parts: string[] = [];
    if (thread.title) parts.push(thread.title);
    if (thread.ownerDisplayName) parts.push(thread.ownerDisplayName);
    if (resolved.projectTitle) parts.push(resolved.projectTitle);
    if (resolved.projectRepoKey) parts.push(resolved.projectRepoKey);
    if (resolved.cloudProject?.repoFullName) parts.push(resolved.cloudProject.repoFullName);
    if (thread.linkedWorkstreams) {
      for (const workstream of thread.linkedWorkstreams) {
        if (workstream.title) parts.push(workstream.title);
      }
    }
    const haystack = parts.join("\n").toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}
