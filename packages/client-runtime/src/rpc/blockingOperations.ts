import { ORCHESTRATION_V2_WS_METHODS, WS_METHODS } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { EnvironmentRpcRequestObservation } from "./client.ts";

export type BlockingRpcOperationKind =
  | "project.create"
  | "project.update"
  | "project.delete"
  | "project.clone"
  | "project.cloneCancel"
  | "project.import"
  | "filesystem.browse"
  | "workspace.addRepository"
  | "workspace.approveLayout"
  | "sourceControl.lookup"
  | "sourceControl.publish"
  | "vcs.switchBranch"
  | "vcs.createBranch"
  | "vcs.createWorktree"
  | "vcs.removeWorktree"
  | "vcs.pull"
  | "vcs.init"
  | "pullRequest.prepareThread"
  | "pullRequest.resolve"
  | "shell.openInEditor"
  | "thread.start"
  | "thread.delete"
  | "thread.archive"
  | "thread.unarchive"
  | "thread.stopSession"
  | "thread.revert"
  | "thread.fork"
  | "thread.mergeBack"
  | "workflow.stop"
  | "workflow.resume"
  | "scheduledTask.update"
  | "server.cleanup"
  | "share.create"
  | "environment.link"
  | "org.create"
  | "org.switch"
  | "org.join"
  | "provider.auth";

const BLOCKING_METHOD_KINDS: Readonly<Record<string, BlockingRpcOperationKind>> = {
  [WS_METHODS.projectsCreateNew]: "project.create",
  [WS_METHODS.projectsCreateFromThread]: "project.create",
  [WS_METHODS.projectsEnsureScratch]: "thread.start",
  [WS_METHODS.projectCloneStart]: "project.clone",
  [WS_METHODS.projectCloneRetry]: "project.clone",
  [WS_METHODS.projectCloneCancel]: "project.cloneCancel",
  [WS_METHODS.agentSessionsImport]: "project.import",
  [WS_METHODS.filesystemBrowse]: "filesystem.browse",
  [WS_METHODS.workspaceAddTaskFolderRepository]: "workspace.addRepository",
  [WS_METHODS.workspaceApproveLayoutCommands]: "workspace.approveLayout",
  [WS_METHODS.sourceControlLookupRepository]: "sourceControl.lookup",
  [WS_METHODS.sourceControlPublishRepository]: "sourceControl.publish",
  [WS_METHODS.vcsSwitchRef]: "vcs.switchBranch",
  [WS_METHODS.vcsCreateRef]: "vcs.createBranch",
  [WS_METHODS.vcsCreateWorktree]: "vcs.createWorktree",
  [WS_METHODS.vcsRemoveWorktree]: "vcs.removeWorktree",
  [WS_METHODS.vcsPull]: "vcs.pull",
  [WS_METHODS.vcsInit]: "vcs.init",
  [WS_METHODS.gitPreparePullRequestThread]: "pullRequest.prepareThread",
  [WS_METHODS.gitResolvePullRequest]: "pullRequest.resolve",
  [WS_METHODS.shellOpenInEditor]: "shell.openInEditor",
  [ORCHESTRATION_V2_WS_METHODS.launchThread]: "thread.start",
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: "thread.stopSession",
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: "workflow.stop",
  [WS_METHODS.workflowsCancel]: "workflow.stop",
  [WS_METHODS.workflowsResume]: "workflow.resume",
  [WS_METHODS.scheduledTasksUpsert]: "scheduledTask.update",
  [WS_METHODS.scheduledTasksDelete]: "scheduledTask.update",
  [WS_METHODS.scheduledTasksRunNow]: "scheduledTask.update",
  [WS_METHODS.serverRunStorageCleanup]: "server.cleanup",
  [WS_METHODS.serverReclaimDatabaseSpace]: "server.cleanup",
  [WS_METHODS.guestShareCreate]: "share.create",
  [WS_METHODS.peerLinksLink]: "environment.link",
  [WS_METHODS.peerLinksUnlink]: "environment.link",
};

const BLOCKING_PROJECT_MUTATION_KINDS: Readonly<Record<string, BlockingRpcOperationKind>> = {
  "project.create": "project.create",
  "project.update": "project.update",
  "project.delete": "project.delete",
};

const BLOCKING_ORCHESTRATION_COMMAND_KINDS: Readonly<Record<string, BlockingRpcOperationKind>> = {
  "thread.create": "thread.start",
  "thread.delete": "thread.delete",
  "thread.archive": "thread.archive",
  "thread.unarchive": "thread.unarchive",
  "thread.stop": "thread.stopSession",
  "provider-session.detach": "thread.stopSession",
  "checkpoint.rollback": "thread.revert",
  "thread.fork": "thread.fork",
  "thread.merge_back": "thread.mergeBack",
  "thread.project.adopt-folder": "project.update",
};

/**
 * Identifies user-initiated RPCs that should surface in the global loading indicator
 * if they stall. Passive reads, polls, and subscriptions return null.
 */
export function classifyBlockingRpcOperation(
  observation: Pick<EnvironmentRpcRequestObservation, "method" | "action">,
): BlockingRpcOperationKind | null {
  if (observation.method === WS_METHODS.projectsMutate) {
    return observation.action === undefined
      ? "project.update"
      : (BLOCKING_PROJECT_MUTATION_KINDS[observation.action] ?? null);
  }
  if (observation.method === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
    return observation.action === undefined
      ? null
      : (BLOCKING_ORCHESTRATION_COMMAND_KINDS[observation.action] ?? null);
  }
  return BLOCKING_METHOD_KINDS[observation.method] ?? null;
}

const BLOCKING_OPERATION_LABELS: Readonly<Record<BlockingRpcOperationKind, string>> = {
  "project.create": msg("Adding project…"),
  "project.update": msg("Updating project…"),
  "project.delete": msg("Removing project…"),
  "project.clone": msg("Starting clone…"),
  "project.cloneCancel": msg("Canceling clone…"),
  "project.import": msg("Importing threads…"),
  "filesystem.browse": msg("Loading folders…"),
  "workspace.addRepository": msg("Adding repository…"),
  "workspace.approveLayout": msg("Saving layout approval…"),
  "sourceControl.lookup": msg("Looking up repository…"),
  "sourceControl.publish": msg("Publishing repository…"),
  "vcs.switchBranch": msg("Switching branch…"),
  "vcs.createBranch": msg("Creating branch…"),
  "vcs.createWorktree": msg("Creating worktree…"),
  "vcs.removeWorktree": msg("Removing worktree…"),
  "vcs.pull": msg("Pulling changes…"),
  "vcs.init": msg("Initializing repository…"),
  "pullRequest.prepareThread": msg("Opening pull request thread…"),
  "pullRequest.resolve": msg("Looking up pull request…"),
  "shell.openInEditor": msg("Opening in editor…"),
  "thread.start": msg("Starting thread…"),
  "thread.delete": msg("Deleting thread…"),
  "thread.archive": msg("Archiving thread…"),
  "thread.unarchive": msg("Restoring thread…"),
  "thread.stopSession": msg("Stopping session…"),
  "thread.revert": msg("Reverting thread…"),
  "thread.fork": msg("Forking thread…"),
  "thread.mergeBack": msg("Merging thread…"),
  "workflow.stop": msg("Stopping workflow…"),
  "workflow.resume": msg("Resuming workflow…"),
  "scheduledTask.update": msg("Updating scheduled task…"),
  "server.cleanup": msg("Cleaning up storage…"),
  "share.create": msg("Creating share link…"),
  "environment.link": msg("Updating environment link…"),
  "org.create": msg("Creating organization…"),
  "org.switch": msg("Switching organization…"),
  "org.join": msg("Joining organization…"),
  "provider.auth": msg("Updating provider…"),
};

export function blockingOperationLabel(
  kind: BlockingRpcOperationKind,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(BLOCKING_OPERATION_LABELS[kind]);
}

export interface BlockingOperationEntry {
  readonly id: string;
  readonly kind: BlockingRpcOperationKind;
  readonly environmentId: string;
  readonly environmentLabel: string;
}

export function describeBlockingOperations(
  operations: ReadonlyArray<BlockingOperationEntry>,
  resolve: MFunctionType = mFallback,
): { readonly title: string; readonly description: string | null } | null {
  const latest = operations.at(-1);
  if (latest === undefined) return null;
  const title = blockingOperationLabel(latest.kind, resolve);
  const additionalCount = operations.length - 1;
  if (additionalCount > 0) {
    return {
      title,
      description:
        latest.environmentLabel.length > 0
          ? resolve(
              msg("{environment} · {count, plural, one {+{count} more} other {+{count} more}}", {
                environment: latest.environmentLabel,
                count: additionalCount,
              }),
            )
          : resolve(
              msg(
                "{count, plural, one {+{count} more in progress} other {+{count} more in progress}}",
                {
                  count: additionalCount,
                },
              ),
            ),
    };
  }
  return {
    title,
    description: latest.environmentLabel.length > 0 ? latest.environmentLabel : null,
  };
}

const DEFAULT_BLOCKING_OPERATION_DELAY_MS = 350;

export interface BlockingOperationTracker {
  readonly track: (entry: BlockingOperationEntry) => () => void;
  readonly getVisible: () => ReadonlyArray<BlockingOperationEntry>;
  readonly subscribe: (
    listener: (operations: ReadonlyArray<BlockingOperationEntry>) => void,
  ) => () => void;
  readonly reset: () => void;
}

export function createBlockingOperationTracker(options?: {
  readonly delayMs?: number;
}): BlockingOperationTracker {
  const delayMs = options?.delayMs ?? DEFAULT_BLOCKING_OPERATION_DELAY_MS;
  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const visible = new Map<string, BlockingOperationEntry>();
  const listeners = new Set<(operations: ReadonlyArray<BlockingOperationEntry>) => void>();
  let snapshot: ReadonlyArray<BlockingOperationEntry> = [];

  const publish = () => {
    snapshot = [...visible.values()];
    for (const listener of listeners) {
      listener(snapshot);
    }
  };

  const track = (entry: BlockingOperationEntry): (() => void) => {
    const existingTimer = pendingTimers.get(entry.id);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      pendingTimers.delete(entry.id);
    }

    let settled = false;
    const reveal = () => {
      pendingTimers.delete(entry.id);
      if (settled) return;
      visible.set(entry.id, entry);
      publish();
    };

    if (delayMs <= 0) {
      reveal();
    } else {
      // @effect-diagnostics-next-line globalTimers:off -- UI delay outside Effect runtime
      pendingTimers.set(entry.id, setTimeout(reveal, delayMs));
    }

    return () => {
      if (settled) return;
      settled = true;
      const timer = pendingTimers.get(entry.id);
      if (timer !== undefined) {
        clearTimeout(timer);
        pendingTimers.delete(entry.id);
      }
      if (visible.delete(entry.id)) {
        publish();
      }
    };
  };

  const reset = () => {
    for (const timer of pendingTimers.values()) clearTimeout(timer);
    pendingTimers.clear();
    if (visible.size > 0) {
      visible.clear();
      publish();
    }
  };

  return {
    track,
    getVisible: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      listener(snapshot);
      return () => {
        listeners.delete(listener);
      };
    },
    reset,
  };
}
