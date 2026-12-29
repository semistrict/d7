import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type PersistentThreadIdentity,
  isListedThreadLineage,
} from "@t3tools/contracts/orchestrationV2";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import { fileBasename } from "@t3tools/shared/path";

import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import {
  filterWithoutMovedCopies,
  type ThreadOpenLedger,
  type ThreadSearchShell,
} from "./state/threadSearch.ts";
import { isClosedWorkstreamStatus } from "@t3tools/contracts/workstreams";
import type { WorkstreamSummary } from "./workstreams.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const COMPOSER_THREAD_RESULT_LIMIT = 5;
const COMPOSER_WORKSTREAM_RESULT_LIMIT = 5;

export type ComposerProjectCandidate = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "title" | "workspaceRoot" | "archivedAt" | "isScratch"
>;

export function matchComposerProjectItems(input: {
  projects: ReadonlyArray<ComposerProjectCandidate>;
  environmentId: EnvironmentId;
  query: string;
}) {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const exact: ComposerProjectCandidate[] = [];
  const partial: ComposerProjectCandidate[] = [];
  for (const project of input.projects) {
    if (project.environmentId !== input.environmentId || project.archivedAt || project.isScratch)
      continue;
    const title = foldSearchQuery(project.title);
    // Match the project's own folder; its parent folders are shared with every other project.
    const folder = foldSearchQuery(fileBasename(project.workspaceRoot));
    if (title === query || folder === query) exact.push(project);
    else if (title.includes(query) || folder.includes(query)) partial.push(project);
  }
  return exact
    .concat(partial)
    .slice(0, 5)
    .map((project) => ({
      id: `project:${project.environmentId}:${project.id}`,
      type: "path" as const,
      path: project.workspaceRoot,
      label: project.title,
      description: project.workspaceRoot,
    }));
}

export type ComposerThreadCandidate = ThreadSearchShell &
  Pick<EnvironmentThreadShell, "archivedAt" | "lineage" | "persistentIdentity"> &
  Partial<Pick<EnvironmentThreadShell, "delegatedFrom" | "handoff" | "movedFrom">>;

export interface ComposerThreadItem {
  readonly id: string;
  readonly type: "thread";
  readonly thread: ScopedThreadRef;
  readonly label: string;
  readonly description: string;
  readonly persistentIdentity?: PersistentThreadIdentity | null;
  /** Found only by allowing for a typo in the query. */
  readonly matchedByTypo: boolean;
}

/**
 * Threads to reference from the composer, matched and ranked like the command
 * palette, without subagent threads or other threads' side chats. The agent reads threads
 * on its own server and on the machines it links to, so candidates stay within those, and a
 * linked machine's threads say which machine they are on.
 */
export function matchComposerThreadItems(
  input: {
    shells: ReadonlyArray<ComposerThreadCandidate>;
    environmentId: EnvironmentId;
    /** The machines the composer's environment links to, by name. */
    linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    excludeThreadId: ThreadId | null;
    query: string;
    /** Recency is measured against this time. */
    now: number;
    /** This client's own opens, which rank like the palette's. */
    threadOpens: ThreadOpenLedger;
  },
  resolve: M = mSource,
): ComposerThreadItem[] {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  // Closing an unused side chat deletes it, so only one with a message is offered.
  const isOwnSideChat = (shell: ComposerThreadCandidate) =>
    shell.lineage.sideChat === true &&
    shell.environmentId === input.environmentId &&
    shell.lineage.parentThreadId === input.excludeThreadId &&
    shell.latestUserMessageAt !== null;
  const candidates = filterWithoutMovedCopies(
    input.shells,
    (shell) =>
      (shell.environmentId === input.environmentId ||
        input.linkedEnvironments.has(shell.environmentId)) &&
      !(shell.environmentId === input.environmentId && shell.id === input.excludeThreadId) &&
      shell.archivedAt === null &&
      shell.delegatedFrom == null &&
      (isListedThreadLineage(shell.lineage) || isOwnSideChat(shell)),
  );
  const score = (shell: ComposerThreadCandidate, options: { readonly typos: boolean }) => {
    const base = scoreThreadSearch(query, input.threadOpens.subject(shell, null), input.now, {
      ...options,
      picks: false,
    });
    if (base !== null) return base;
    // Also match persistent agents by their description so `@triage` finds an agent whose role mentions triage.
    const identity = shell.persistentIdentity;
    if (identity != null && foldSearchQuery(identity.description).includes(query)) {
      return scoreThreadSearch(
        foldSearchQuery(identity.name),
        input.threadOpens.subject(shell, null),
        input.now,
        { ...options, picks: false },
      );
    }
    return null;
  };
  return rankSearchItems(candidates, score)
    .slice(0, COMPOSER_THREAD_RESULT_LIMIT)
    .map(({ item: shell }) => {
      const machine =
        shell.environmentId === input.environmentId
          ? undefined
          : input.linkedEnvironments.get(shell.environmentId);
      const identity = shell.persistentIdentity ?? null;
      return {
        id: `thread:${shell.environmentId}:${shell.id}`,
        type: "thread",
        thread: { environmentId: shell.environmentId, threadId: shell.id },
        label: identity?.name ?? shell.title,
        description:
          identity !== null
            ? identity.description
            : isOwnSideChat(shell)
              ? resolve(msg("Side chat"))
              : machine === undefined
                ? resolve(msg({ context: "noun, search result type" })`Thread`)
                : resolve(msg`Thread on ${{ machine }}`),
        ...(identity !== null ? { persistentIdentity: identity } : {}),
        matchedByTypo: score(shell, { typos: false }) === null,
      };
    });
}

export interface ComposerEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
}

export interface ComposerEnvironmentItem {
  readonly id: string;
  readonly type: "environment";
  readonly environmentId: EnvironmentId;
  readonly machine: EnvironmentMachineKind;
  readonly label: string;
  readonly description: string;
}

/**
 * The machines the `@` picker offers, so the agent can link or work there: the client's paired
 * machines and those the composer's environment links to. The composer's own environment is
 * left out. Like threads, they need a query: bare `@` stays a file picker.
 */
export function matchComposerEnvironmentItems(
  input: {
    environments: ReadonlyArray<ComposerEnvironmentCandidate>;
    /** The machines the composer's environment links to, by name. */
    linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    environmentId: EnvironmentId;
    query: string;
  },
  resolve: M = mSource,
): ComposerEnvironmentItem[] {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const paired = new Set(input.environments.map((environment) => environment.environmentId));
  const linkedOnly = Array.from(input.linkedEnvironments, ([environmentId, label]) => ({
    environmentId,
    label,
    machine: "server" as const,
  })).filter((environment) => !paired.has(environment.environmentId));
  return [...input.environments, ...linkedOnly]
    .filter(
      (environment) =>
        environment.environmentId !== input.environmentId &&
        foldSearchQuery(environment.label).includes(query),
    )
    .map((environment) => ({
      id: `environment:${environment.environmentId}`,
      type: "environment",
      environmentId: environment.environmentId,
      machine: environment.machine,
      label: environment.label,
      description: resolve(msg({ context: "noun, search result type" })`Machine`),
    }));
}

export type ComposerWorkstreamCandidate = Pick<
  WorkstreamSummary,
  "id" | "title" | "status" | "teamSlug" | "persistentAgent" | "updatedAt"
>;

export interface ComposerWorkstreamItem<
  T extends ComposerWorkstreamCandidate = ComposerWorkstreamCandidate,
> {
  readonly id: string;
  readonly type: "workstream";
  readonly workstream: T;
  readonly label: string;
  readonly description: string;
}

const WORKSTREAM_STATUS_RANK: Record<WorkstreamSummary["status"], number> = {
  active: 0,
  paused: 1,
  completed: 2,
  archived: 3,
};

function workstreamMatchTier(workstream: ComposerWorkstreamCandidate, query: string): number {
  const title = foldSearchQuery(workstream.title);
  const slug = foldSearchQuery(workstream.persistentAgent?.slug ?? "");
  // Only match opaque `ws_…` ids once the user actually types the prefix, so short queries like
  // `@s` or `@w` never match random base64url characters in unrelated workstream ids.
  const idQuery = query.startsWith("ws_") && query.length > 3;
  const id = idQuery ? foldSearchQuery(workstream.id) : "";
  if (title === query || (slug.length > 0 && slug === query) || (idQuery && id === query)) return 0;
  if (title.startsWith(query) || (slug.length > 0 && slug.startsWith(query))) return 1;
  const words = title.split(/[\s._/-]+/).filter((word) => word.length > 0);
  if (words.some((word) => word.startsWith(query)) || (idQuery && id.startsWith(query))) return 2;
  if (title.includes(query) || (slug.length > 0 && slug.includes(query))) {
    return 3;
  }
  const teamSlug = foldSearchQuery(workstream.teamSlug ?? "");
  const normalizedTeamQuery = query.replace(/^@+/, "");
  if (
    teamSlug.length > 0 &&
    normalizedTeamQuery.length > 0 &&
    teamSlug.includes(normalizedTeamQuery)
  ) {
    return 4;
  }
  const description = foldSearchQuery(workstream.persistentAgent?.description ?? "");
  if (description.length > 0 && description.includes(query)) {
    return 5;
  }
  return -1;
}

function workstreamSearchDescription(status: WorkstreamSummary["status"], resolve: M): string {
  return status === "paused"
    ? resolve(msg({ context: "search result type with status" })`Workstream · Paused`)
    : resolve(msg({ context: "noun, search result type" })`Workstream`);
}

/**
 * Open workstreams to reference from the `@` composer menu. Unlike threads, a workstream stays
 * mentionable even from inside its own coordinator or member threads. Completed and archived
 * workstreams are left out so closed work does not crowd out active threads and files. Like
 * threads and machines, bare `@` stays a file picker.
 */
export function matchComposerWorkstreamItems<T extends ComposerWorkstreamCandidate>(
  input: {
    workstreams: ReadonlyArray<T>;
    query: string;
  },
  resolve: M = mSource,
): ComposerWorkstreamItem<T>[] {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const ranked: Array<{ readonly tier: number; readonly workstream: T }> = [];
  for (const workstream of input.workstreams) {
    if (isClosedWorkstreamStatus(workstream.status)) continue;
    const tier = workstreamMatchTier(workstream, query);
    if (tier === -1) continue;
    ranked.push({ tier, workstream });
  }
  ranked.sort((left, right) => {
    if (left.tier !== right.tier) return left.tier - right.tier;
    const statusDiff =
      WORKSTREAM_STATUS_RANK[left.workstream.status] -
      WORKSTREAM_STATUS_RANK[right.workstream.status];
    if (statusDiff !== 0) return statusDiff;
    const leftUpdated = left.workstream.updatedAt ? Date.parse(left.workstream.updatedAt) : 0;
    const rightUpdated = right.workstream.updatedAt ? Date.parse(right.workstream.updatedAt) : 0;
    if (
      Number.isFinite(leftUpdated) &&
      Number.isFinite(rightUpdated) &&
      leftUpdated !== rightUpdated
    ) {
      return rightUpdated - leftUpdated;
    }
    return left.workstream.title.localeCompare(right.workstream.title);
  });
  return ranked.slice(0, COMPOSER_WORKSTREAM_RESULT_LIMIT).map(({ workstream }) => ({
    id: `workstream:${workstream.id}`,
    type: "workstream",
    workstream,
    label: workstream.title.trim() || workstream.id,
    description: workstreamSearchDescription(workstream.status, resolve),
  }));
}
