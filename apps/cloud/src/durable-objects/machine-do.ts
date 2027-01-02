import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  type CloudCall,
  type CloudCallResult,
  type Delivery,
  type DeliveryPolicy,
  WORKSTREAM_PR_PREFIX,
  WORKSTREAM_WATCH_PREFIX,
} from "@t3tools/contracts/dockyardProtocol";
import type { MessageAuthorAttribution } from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { CloudPeerAccess, DEFAULT_CLOUD_PEER_ACCESS } from "@t3tools/contracts/settings";
import { SIDE_PANEL_PAGE_ROUTE_PREFIX } from "@t3tools/contracts/sidePanel";
import type { ThreadHold } from "@t3tools/contracts/threadHold";
import type { WaitingPrompts } from "@t3tools/contracts/waitingPrompts";
import type { WorkstreamCoordinatorModelSelection } from "@t3tools/contracts/workstreams";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeCoordinatorModelSelection = Schema.decodeOption(ModelSelection);
const decodeCloudPeerAccess = Schema.decodeUnknownOption(CloudPeerAccess);

import { machineStub } from "../http/machines.ts";
import { randomToken } from "../lib/crypto.ts";
import { DurableObject } from "cloudflare:workers";
import { orgStub, threadStub, userProfileStub, type AppEnv } from "../env.ts";
import { runSqlMigrations } from "../db/migrate.ts";
import {
  ALARM_HISTORY_PRUNE_MAX_CHUNKS,
  CONSTRUCTOR_HISTORY_PRUNE_MAX_CHUNKS,
  HISTORY_PRUNE_ALARM_DELAY_MS,
  MACHINE_HISTORY_CHUNK_BYTES,
  MACHINE_HISTORY_MAX_THREAD_BYTES,
  MACHINE_HISTORY_MAX_THREAD_CHUNKS,
  deleteHistoryEntryInChunks,
  historyChunkCountForBytes,
  isSqliteStorageFullError,
  pruneThreadHistory,
  totalThreadHistoryChunks,
} from "../lib/machine-history.ts";
import { formatCollaboratorPromptText } from "../lib/message-author.ts";
import {
  parseSyncedShell,
  repoOwnerNamespace,
  resolveThreadTargetOrgId,
  syncedRunningThreadsForMemory,
  syncedShellListedThreads,
  syncedShellProjects,
  syncedShellThreadOrProjectBinding,
  syncedShellThreadProjectBindings,
  syncedThreadLocation,
  syncedThreadTitle,
  type OrgThreadProjectScope,
  type SyncedListedThread,
  type SyncedShell,
  type SyncedThreadProjectBinding,
  type ThreadProjectRepoBinding,
} from "../lib/synced-shell.ts";
import { selectionPrefix, watchPrefix } from "../workstreams/workstreamWatches.ts";
import { parseWatchDeliverySeq } from "../workstreams/watchDeliverySeq.ts";
import { MachineLink, machineLinkMigration } from "../threads/MachineLink.ts";
import {
  type QuestionHandover,
  type QuestionNews,
  Questions,
  questionsMigration,
} from "../threads/Questions.ts";
import { WebPrompts, webPromptsMigration } from "../threads/WebPrompts.ts";
import {
  WorkstreamOverviews,
  workstreamThreadFactsMigration,
} from "../threads/WorkstreamOverviews.ts";
import type { SnapshotFacts } from "../threads/threadFacts.ts";
import {
  WorkstreamThreads,
  workstreamThreadsMigration,
  workstreamWatchHoldsMigration,
} from "../threads/WorkstreamThreads.ts";

type Reply = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
  credential?: string;
  expiresAt?: string;
  error?: string;
};
type Machine = { owner: string; environmentId: string | null; label: string | null };
type CollabRole = "owner" | "collaborate" | "view";
type CollabSocketAttachment = {
  kind: "collab";
  id: string;
  threadId: string;
  userId: string;
  orgId: string;
  sessionId?: string;
  role: CollabRole;
  ownerUserId?: string;
  ownerDisplayName?: string;
};

const MAX_COLLAB_SOCKETS = 64;
const MAX_PEER_STREAMS = 64;
const PEER_PROBE_TIMEOUT_MS = 15_000;
const PEER_HTTP_TIMEOUT_MS = 305_000;
const PEER_STREAM_HEAD_TIMEOUT_MS = 15_000;
const PEER_STREAM_MAX_QUEUED_BYTES = 2 * 1024 * 1024;
const PEER_HTTP_MAX_BODY_BYTES = 64 * 1024 * 1024;
const PEER_HTTP_CHUNK_BYTES = 512 * 1024;

const PEER_REQUEST_HEADERS = new Set([
  "content-type",
  "content-encoding",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "t3-mode-limit",
  "t3-sender-thread",
  "t3-link-label",
  "t3-question-cursor",
]);

function isAllowedPeerPath(pathname: string, method: string): boolean {
  if (pathname === "/.well-known/t3/environment") return method === "GET";
  if (pathname === "/mcp") return method === "POST";
  if (
    pathname === "/api/links/thread/stream" ||
    pathname === "/api/links/thread/history" ||
    pathname === "/api/links/thread/item"
  ) {
    return method === "GET";
  }
  if (pathname.startsWith("/api/attachments/upload/")) return method === "POST";
  return false;
}

type PeerStreamEntry = {
  resolveHead: (head: { status: number; headers?: Record<string, string>; body?: string }) => void;
  headSettled: boolean;
  headTimer: ReturnType<typeof setTimeout>;
  enqueue: (chunk: Uint8Array) => void;
  close: () => void;
};

const API_REQUEST_HEADERS = new Set([
  "authorization",
  "content-type",
  "content-encoding",
  "dpop",
  "if-none-match",
  "if-modified-since",
  "if-range",
  "range",
  "accept",
  "x-t3-orchestration-protocol",
]);
/**
 * A side panel's page can send its own server any header. These are not from the page. Without
 * `accept-encoding` the machine answers uncompressed, and the edge compresses for the browser.
 */
const EDGE_REQUEST_HEADER =
  /^(?:cf-|x-forwarded-|x-real-ip$|host$|connection$|cdn-loop$|accept-encoding$)/;

function isCollabRole(value: string): value is CollabRole {
  return value === "owner" || value === "collaborate" || value === "view";
}

function isCollabAttachment(value: unknown): value is CollabSocketAttachment {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "collab" &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { threadId?: unknown }).threadId === "string" &&
    typeof (value as { userId?: unknown }).userId === "string"
  );
}

function decodeHeaderValue(value: string | null): string {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export class MachineDO extends DurableObject<AppEnv> {
  private readonly pending = new Map<string, (reply: Reply) => void>();
  private readonly peerStreams = new Map<string, PeerStreamEntry>();
  private readonly link: MachineLink;
  private readonly questions: Questions;
  private readonly prompts: WebPrompts;
  private readonly workstreams: WorkstreamThreads;
  private readonly overviews: WorkstreamOverviews;
  private historyPruneAt: number | null = null;
  private lastSeenWriteMs = 0;
  private static readonly LAST_SEEN_WRITE_INTERVAL_MS = 5 * 60_000;
  private readonly wakeChanged: () => void;
  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    // Recover before migrations so a DO already at Cloudflare's 10 GB SQLite cap can still boot.
    const initialPrune = pruneThreadHistory(ctx.storage.sql, {
      targetChunks: MACHINE_HISTORY_MAX_THREAD_CHUNKS,
      maxDeleteChunks: CONSTRUCTOR_HISTORY_PRUNE_MAX_CHUNKS,
    });
    const migrations = [
      {
        id: "004_status_seq",
        statements: [
          "CREATE TABLE IF NOT EXISTS machine_status_seq (id INTEGER PRIMARY KEY CHECK(id=1), seq INTEGER NOT NULL)",
        ],
      },
      {
        id: "003_sign_in",
        statements: [
          "CREATE TABLE IF NOT EXISTS sign_in (id INTEGER PRIMARY KEY, challenge TEXT NOT NULL)",
        ],
      },
      {
        id: "002_pairing",
        statements: ["CREATE TABLE IF NOT EXISTS claimed (id INTEGER PRIMARY KEY)"],
      },
      {
        id: "001_machine",
        statements: [
          "CREATE TABLE IF NOT EXISTS machine (id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,environmentId TEXT,label TEXT)",
          "CREATE TABLE IF NOT EXISTS history (name TEXT, part INTEGER, content BLOB, PRIMARY KEY(name,part))",
          "CREATE TABLE IF NOT EXISTS revisions (name TEXT PRIMARY KEY, revision TEXT NOT NULL)",
        ],
      },
      {
        id: "005_machine_last_seen",
        statements: [
          "CREATE TABLE IF NOT EXISTS machine_last_seen (id INTEGER PRIMARY KEY CHECK(id=1), at TEXT NOT NULL)",
        ],
      },
      {
        id: "006_peer_access",
        statements: [
          "CREATE TABLE IF NOT EXISTS machine_peer_access (id INTEGER PRIMARY KEY CHECK(id=1), access TEXT NOT NULL)",
        ],
      },
      machineLinkMigration,
      questionsMigration,
      webPromptsMigration,
      workstreamThreadsMigration,
      workstreamWatchHoldsMigration,
      workstreamThreadFactsMigration,
    ];
    let needsMorePrune = initialPrune.moreToPrune;
    try {
      runSqlMigrations(ctx.storage.sql, migrations);
    } catch (error) {
      if (!isSqliteStorageFullError(error)) throw error;
      const emergency = pruneThreadHistory(ctx.storage.sql, {
        targetChunks: 0,
        maxDeleteChunks: CONSTRUCTOR_HISTORY_PRUNE_MAX_CHUNKS,
      });
      needsMorePrune = needsMorePrune || emergency.moreToPrune;
      runSqlMigrations(ctx.storage.sql, migrations);
    }
    this.wakeChanged = () => {
      const wakes = [
        this.questions?.nextWake() ?? null,
        this.prompts?.nextWake() ?? null,
        this.workstreams?.nextWake() ?? null,
        this.overviews?.nextWake() ?? null,
        this.historyPruneAt,
      ].filter((at): at is number => at !== null);
      const update =
        wakes.length === 0 ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(Math.min(...wakes));
      ctx.waitUntil(Promise.resolve(update).catch(() => undefined));
    };
    const wakeChanged = this.wakeChanged;
    this.questions = new Questions(ctx, {
      owner: () => this.machine?.owner ?? null,
      environmentId: () => this.machine?.environmentId ?? null,
      peer: (machineId) => env.MACHINE_DO.getByName(machineId),
      findMachine: (target) => this.findMachine(target),
      wakeChanged,
    });
    this.prompts = new WebPrompts(ctx, {
      wakeChanged,
      changed: (threadId) => this.showWaitingPrompts(threadId),
    });
    this.workstreams = new WorkstreamThreads(ctx, {
      owner: () => this.machine?.owner ?? null,
      environmentId: () => this.machine?.environmentId ?? null,
      machineId: () => this.selfMachineId(),
      hasThread: (threadId) => this.hasThread(threadId),
      orgIds: async (owner) =>
        (await userProfileStub(env, owner).listCachedOrgs()).map(({ orgId }) => orgId),
      org: (orgId) => orgStub(env, orgId),
      followed: (threadIds) => this.overviews.follow(threadIds),
      newsTaken: (threadId) => this.overviews.newsTaken(threadId),
      wakeChanged,
    });
    this.overviews = new WorkstreamOverviews(ctx.storage.sql, {
      owner: () => this.machine?.owner ?? null,
      orgIdsOf: (threadId) => this.workstreams.orgIdsOf(threadId),
      org: (orgId) => orgStub(env, orgId),
      upload: async (name) => {
        const owner = this.machine?.owner;
        return owner === undefined ? null : this.history(owner, name);
      },
      wakeChanged,
    });
    const integration = (id: string) => {
      const match = /^integration:([^:]+):([^:]+)$/.exec(id);
      return match ? { link: env.INTEGRATION_DO.getByName(match[1]!), id: match[2]! } : null;
    };
    this.link = new MachineLink(ctx, {
      authorize: (delivery, defer) => {
        if (delivery.id.startsWith("cloud-memory:")) {
          return Promise.resolve(defer ? false : Date.now() + 30_000);
        }
        const target = integration(delivery.id);
        if (!target) return;
        const machine = this.machine;
        return machine?.environmentId
          ? target.link.claim(
              target.id,
              machine.owner,
              machine.environmentId,
              delivery.threadId,
              defer,
            )
          : Promise.resolve(false);
      },
      confirm: (delivery, outcome) => {
        const target = integration(delivery.id);
        if (target)
          return target.link.confirm(target.id, this.machine?.environmentId ?? "", outcome);
        if (
          delivery.id.startsWith(WORKSTREAM_PR_PREFIX) &&
          (outcome.type === "refused" || outcome.type === "moved")
        ) {
          const owner = this.machine?.owner;
          const wsId = delivery.id.slice(WORKSTREAM_PR_PREFIX.length).split(":")[0];
          if (owner && wsId) {
            return (async () => {
              const orgIds = (await userProfileStub(env, owner).listCachedOrgs()).map(
                ({ orgId }) => orgId,
              );
              await Promise.all(
                orgIds.map((orgId) =>
                  orgStub(env, orgId).handlePrNoticeRefused(
                    wsId,
                    delivery.threadId,
                    delivery.text,
                    delivery.notice?.outcome === "failed",
                  ),
                ),
              );
            })();
          }
        }
        return;
      },
      followedThreads: () => [
        ...new Set([...this.questions.followedThreads(), ...this.workstreams.followedThreads()]),
      ],
      describedThreads: () => this.workstreams.describedThreads(),
      connected: () => {
        ctx.waitUntil(this.workstreams.refresh());
        this.notifyOrgsConnectivity(true, { kind: "threads" });
      },
      holds: () => this.questions.holds(),
      syncHolds: () => this.workstreams.syncHolds(),
      syncHoldsSeq: () => this.workstreams.holdsSeq(),
      delivered: (delivery, outcome) => {
        if (delivery.id.startsWith(WORKSTREAM_WATCH_PREFIX) && outcome.type === "accepted") {
          const parsed = parseWatchDeliverySeq(delivery.id);
          const owner = this.machine?.owner;
          if (parsed && owner && env.USER_PROFILE_DO && env.ORG_DO) {
            ctx.waitUntil(
              (async () => {
                const orgIds = (await userProfileStub(env, owner).listCachedOrgs()).map(
                  ({ orgId }) => orgId,
                );
                await Promise.all(
                  orgIds.map((orgId) =>
                    orgStub(env, orgId)
                      .acknowledgeCoordinatorEvents(
                        parsed.workstreamId,
                        delivery.threadId,
                        parsed.maxSeq,
                      )
                      .catch(() => undefined),
                  ),
                );
              })().catch(() => undefined),
            );
          }
          return;
        }
        if (
          delivery.id.startsWith("integration:") ||
          delivery.id.startsWith(WORKSTREAM_WATCH_PREFIX) ||
          delivery.id.startsWith(WORKSTREAM_PR_PREFIX)
        )
          return;
        (delivery.author === undefined ? this.questions : this.prompts).delivered(
          delivery,
          outcome,
        );
      },
      coordinatorStartAccepted: (frame) => {
        const owner = this.machine?.owner;
        if (!owner || !env.USER_PROFILE_DO || !env.ORG_DO) return;
        ctx.waitUntil(
          (async () => {
            const orgIds = (await userProfileStub(env, owner).listCachedOrgs()).map(
              ({ orgId }) => orgId,
            );
            await Promise.all(
              orgIds.map((orgId) =>
                orgStub(env, orgId)
                  .handleCoordinatorStartAccepted(frame.workstreamId, frame.threadId)
                  .catch(() => undefined),
              ),
            );
          })().catch(() => undefined),
        );
      },
      coordinatorStartRefused: (frame) => {
        const owner = this.machine?.owner;
        if (!owner) return;
        return (async () => {
          const orgIds = (await userProfileStub(env, owner).listCachedOrgs()).map(
            ({ orgId }) => orgId,
          );
          await Promise.all(
            orgIds.map((orgId) =>
              orgStub(env, orgId).handleCoordinatorStartRefused(frame.workstreamId, frame.threadId),
            ),
          );
        })();
      },
      reported: (report) => {
        this.questions.review(report.threadId);
        this.workstreams.reported(report);
      },
      released: (threadId, holdIds) => {
        const questionHolds = holdIds.filter((id) => !id.startsWith(WORKSTREAM_WATCH_PREFIX));
        const workstreamHolds = holdIds.filter((id) => id.startsWith(WORKSTREAM_WATCH_PREFIX));
        if (questionHolds.length > 0) this.questions.released(threadId, questionHolds);
        if (workstreamHolds.length > 0) this.workstreams.released(threadId, workstreamHolds);
      },
    });
    this.questions.link = this.link;
    this.prompts.link = this.link;
    this.workstreams.link = this.link;
    if (needsMorePrune) {
      this.scheduleHistoryPrune();
    }
  }

  private scheduleHistoryPrune(): void {
    const nextAt = Date.now() + HISTORY_PRUNE_ALARM_DELAY_MS;
    if (this.historyPruneAt !== null && this.historyPruneAt <= nextAt) return;
    this.historyPruneAt = nextAt;
    this.wakeChanged();
  }
  private get machine() {
    return this.ctx.storage.sql
      .exec<Machine>("SELECT owner, environmentId, label FROM machine")
      .toArray()[0];
  }
  private readLastSeenAtSync(): string | null {
    return (
      this.ctx.storage.sql
        .exec<{ at: string }>("SELECT at FROM machine_last_seen WHERE id = 1")
        .toArray()[0]?.at ?? null
    );
  }
  private touchLastSeen(force = false): void {
    const now = DateTime.nowUnsafe();
    const nowMs = now.epochMilliseconds;
    if (!force) {
      if (nowMs - this.lastSeenWriteMs < MachineDO.LAST_SEEN_WRITE_INTERVAL_MS) {
        return;
      }
      const stored = this.readLastSeenAtSync();
      const storedMs = stored ? Date.parse(stored) : Number.NaN;
      if (!Number.isNaN(storedMs) && nowMs - storedMs < MachineDO.LAST_SEEN_WRITE_INTERVAL_MS) {
        this.lastSeenWriteMs = storedMs;
        return;
      }
    }
    try {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO machine_last_seen VALUES (1, ?)",
        DateTime.formatIso(now),
      );
      this.lastSeenWriteMs = nowMs;
    } catch (error) {
      if (!isSqliteStorageFullError(error)) throw error;
      this.lastSeenWriteMs = nowMs;
    }
  }
  private get host() {
    return this.ctx.getWebSockets("host").find((s) => s.readyState === 1);
  }

  enroll(
    owner: string,
    options?: {
      readonly environmentId?: string | null | undefined;
      readonly label?: string | null | undefined;
      readonly machineId?: string | null | undefined;
    },
  ) {
    const sql = this.ctx.storage.sql;
    const environmentId = options?.environmentId?.trim() || null;
    const label = options?.label?.trim() || environmentId;
    const machineId = options?.machineId?.trim() || null;
    return this.ctx.storage.transactionSync(() => {
      if (
        this.machine ||
        !sql.exec("INSERT OR IGNORE INTO claimed VALUES(1) RETURNING id").toArray().length
      )
        return false;
      sql.exec(
        "INSERT INTO machine(id,owner,environmentId,label) VALUES(1,?,?,?)",
        owner,
        environmentId,
        label,
      );
      if (machineId) {
        sql.exec("INSERT OR REPLACE INTO machine_identity VALUES (1, ?)", machineId);
      }
      return true;
    });
  }

  /** Publishes initial directory membership to orgs after the user profile lists this machine. */
  announceEnrolled(owner: string, machineId?: string | null) {
    this.rememberMachineId(machineId);
    const machine = this.machine;
    if (!machine || machine.owner !== owner || !machine.environmentId) return;
    this.notifyOrgsConnectivity(Boolean(this.host), {
      kind: "host",
      environmentId: machine.environmentId,
      label: machine.label,
    });
  }
  resume(owner: string, challenge: string) {
    if (this.machine?.owner !== owner) return false;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO sign_in VALUES(1, ?)", challenge);
    return true;
  }
  linkedOwner(environmentId: string, challenge?: string): string | null {
    if (
      challenge &&
      !this.ctx.storage.sql.exec("SELECT 1 FROM sign_in WHERE challenge=?", challenge).toArray()
        .length
    )
      return null;
    const current = this.machine;
    return current && (!current.environmentId || current.environmentId === environmentId)
      ? current.owner
      : null;
  }
  linked(environmentId: string, challenge?: string) {
    return Boolean(this.linkedOwner(environmentId, challenge));
  }
  async disconnect(id: string) {
    const current = this.machine;
    if (!current) return;
    await userProfileStub(this.env, current.owner).removeMachine(id);
    await this.revoke(current.owner);
  }
  private readStatusSeqSync(): number {
    const row = this.ctx.storage.sql
      .exec<{ seq: number }>("SELECT seq FROM machine_status_seq WHERE id = 1")
      .toArray()[0];
    return row && Number.isFinite(row.seq) && row.seq > 0 ? row.seq : 0;
  }

  private nextStatusSeqSync(): number {
    const next = this.readStatusSeqSync() + 1;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO machine_status_seq VALUES(1, ?)", next);
    return next;
  }

  private readPeerAccessSync(): CloudPeerAccess {
    const raw = this.ctx.storage.sql
      .exec<{ access: string }>("SELECT access FROM machine_peer_access WHERE id = 1")
      .toArray()[0]?.access;
    return Option.getOrElse(decodeCloudPeerAccess(raw), () => DEFAULT_CLOUD_PEER_ACCESS);
  }

  private writePeerAccessSync(raw: unknown): void {
    const decoded = decodeCloudPeerAccess(raw);
    if (Option.isNone(decoded)) return;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO machine_peer_access VALUES (1, ?)",
      decoded.value,
    );
  }

  describe(owner: string) {
    const machine = this.machine;
    if (machine?.owner !== owner) return null;
    const online = Boolean(this.host);
    return {
      environmentId: machine.environmentId,
      label: machine.label,
      online,
      lastSeenAt: online ? DateTime.formatIso(DateTime.nowUnsafe()) : this.readLastSeenAtSync(),
      protocol: this.link.protocol,
      statusSeq: this.readStatusSeqSync(),
      peerAccess: this.readPeerAccessSync(),
    };
  }
  private rememberMachineId(machineId?: string | null) {
    const clean = machineId?.trim();
    if (!clean) return;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO machine_identity VALUES (1, ?)", clean);
  }

  private selfMachineId(): string | null {
    return (
      this.ctx.id?.name ??
      this.ctx.storage.sql
        .exec<{ machine_id: string }>("SELECT machine_id FROM machine_identity WHERE id = 1")
        .toArray()[0]?.machine_id ??
      null
    );
  }

  private notifyOrgsConnectivity(
    online: boolean,
    options?: {
      readonly kind?: "threads" | "host" | "both";
      readonly environmentId?: string | null;
      readonly label?: string | null;
      readonly removed?: boolean;
    },
  ): void {
    const machine = this.machine;
    const owner = machine?.owner;
    const kind = options?.kind ?? "both";
    const seq = owner && kind !== "threads" ? this.nextStatusSeqSync() : undefined;
    const machineId = this.selfMachineId();
    if (!owner || !machineId || !this.env.USER_PROFILE_DO || !this.env.ORG_DO) return;
    const environmentId =
      options?.environmentId !== undefined
        ? options.environmentId
        : (machine.environmentId ?? null);
    const label = options?.label !== undefined ? options.label : (machine.label ?? null);
    const removed = options?.removed === true;
    this.ctx.waitUntil(
      (async () => {
        const orgIds = (await userProfileStub(this.env, owner).listCachedOrgs()).map(
          ({ orgId }) => orgId,
        );
        await Promise.all(
          orgIds.map((orgId) =>
            orgStub(this.env, orgId)
              .handleMachineConnectivityChanged(owner, machineId, online, {
                environmentId,
                label,
                kind,
                ...(seq !== undefined ? { seq } : {}),
                ...(removed ? { removed: true } : {}),
              })
              .catch(() => undefined),
          ),
        );
      })().catch(() => undefined),
    );
  }

  async revoke(owner: string) {
    if (this.machine?.owner !== owner) return;
    await this.questions.close();
    if (this.machine?.owner !== owner) return;
    const machineId = this.selfMachineId();
    const removedThreadIds = this.ctx.storage.sql
      .exec<{ name: string }>("SELECT name FROM revisions WHERE name LIKE 'thread:%'")
      .toArray()
      .map((row) => row.name.slice("thread:".length));
    // Publish the removal tombstone synchronously with deleting the machine so no host
    // reconnect/disconnect during question cleanup can allocate a higher statusSeq after it.
    this.notifyOrgsConnectivity(false, { kind: "both", removed: true });
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM sign_in");
      this.ctx.storage.sql.exec("DELETE FROM machine");
      this.ctx.storage.sql.exec("DELETE FROM machine_last_seen");
      this.ctx.storage.sql.exec("DELETE FROM machine_peer_access");
      this.ctx.storage.sql.exec("DELETE FROM history");
      this.ctx.storage.sql.exec("DELETE FROM revisions");
      this.prompts.forget();
      this.workstreams.forget();
      this.overviews.forget();
      this.link.forget();
    });
    if (machineId && this.env.THREAD_DO && removedThreadIds.length > 0) {
      this.ctx.waitUntil(
        Promise.all(
          removedThreadIds.map((threadId) =>
            Promise.resolve(threadStub(this.env, machineId, threadId)?.deleteThread(owner)).catch(
              () => undefined,
            ),
          ),
        ),
      );
    }
    for (const ws of this.ctx.getWebSockets()) ws.close(4003, "Unlinked");
    this.lastSeenWriteMs = 0;
    this.historyPruneAt = null;
    await this.ctx.storage.deleteAlarm();
  }

  override async alarm() {
    if (this.historyPruneAt !== null && this.historyPruneAt <= Date.now()) {
      this.historyPruneAt = null;
      const result = pruneThreadHistory(this.ctx.storage.sql, {
        targetChunks: MACHINE_HISTORY_MAX_THREAD_CHUNKS,
        maxDeleteChunks: ALARM_HISTORY_PRUNE_MAX_CHUNKS,
      });
      if (result.moreToPrune) {
        this.historyPruneAt = Date.now() + HISTORY_PRUNE_ALARM_DELAY_MS;
      }
      this.wakeChanged();
    }
    this.prompts.tick();
    await Promise.all([this.questions.tick(), this.workstreams.tick(), this.overviews.tick()]);
  }

  queueWorkstreamNotice(owner: string, workstream: string, delivery: Delivery): boolean {
    if (this.machine?.owner !== owner) return false;
    // Direct PR notices rely on v3 settled-thread handling and local watch deduplication.
    if (delivery.id.startsWith(WORKSTREAM_PR_PREFIX) && (this.link.protocol ?? 0) < 3) {
      return false;
    }
    // Only the latest catch-up is needed after time offline. Leave in-flight deliveries alone.
    if (!this.link.connected)
      this.link.recallMatching(delivery.threadId, selectionPrefix(workstream));
    this.link.deliver(delivery);
    return true;
  }

  recallWorkstreamNotice(
    owner: string,
    threadId: string,
    workstream: string,
    selectionOnly = false,
  ) {
    if (this.machine?.owner === owner)
      this.link.recallMatching(
        threadId,
        selectionOnly ? selectionPrefix(workstream) : watchPrefix(workstream),
      );
  }

  retireWorkstreamCoordinator(
    owner: string,
    threadId: string,
    workstreamId: string,
    options?: { readonly interrupt?: boolean },
  ) {
    if (this.machine?.owner !== owner) return;
    this.recallWorkstreamNotice(owner, threadId, workstreamId);
    this.link.deliver({
      type: "retire-coordinator",
      id: "retire-coordinator:" + randomToken(),
      threadId: ThreadId.make(threadId),
      workstreamId,
      ...(options?.interrupt ? { interrupt: true } : {}),
    });
  }

  settleWorkstreamThread(
    owner: string,
    threadId: string,
    workstreamId: string,
    options?: { readonly requestedAt?: string },
  ): { readonly queued: boolean; readonly reason?: string } {
    if (this.machine?.owner !== owner) {
      return { queued: false, reason: "owner_mismatch" };
    }
    if ((this.link.protocol ?? 0) < 5) {
      return { queued: false, reason: "protocol_lt_5" };
    }
    this.recallWorkstreamNotice(owner, threadId, workstreamId);
    this.link.deliver({
      type: "settle-thread",
      id: "settle-thread:" + randomToken(),
      threadId: ThreadId.make(threadId),
      workstreamId: TrimmedNonEmptyString.make(workstreamId),
      ...(options?.requestedAt ? { requestedAt: options.requestedAt } : {}),
    });
    return { queued: true };
  }

  startWorkstreamCoordinator(
    owner: string,
    input: {
      readonly threadId: string;
      readonly workstreamId: string;
      readonly orgId?: string;
      readonly title: string;
      readonly goal: string;
      readonly projectRepos: ReadonlyArray<string>;
      readonly avatarSeed: string;
      readonly prompt: string;
      readonly modelSelection?: WorkstreamCoordinatorModelSelection | null;
    },
  ):
    | { readonly started: true; readonly environmentId: string | null }
    | { readonly started: false } {
    if (this.machine?.owner !== owner) return { started: false };
    if (!this.link.connected || (this.link.protocol ?? 0) < 3) return { started: false };
    const decodedModelSelection =
      input.modelSelection != null
        ? decodeCoordinatorModelSelection(input.modelSelection)
        : Option.none<ModelSelection>();
    this.link.deliver({
      type: "start-coordinator",
      id: "start-coordinator:" + randomToken(),
      threadId: ThreadId.make(input.threadId),
      workstreamId: TrimmedNonEmptyString.make(input.workstreamId),
      title: TrimmedNonEmptyString.make(input.title.trim() || "Workstream"),
      goal: input.goal,
      projectRepos: [...input.projectRepos],
      avatarSeed: TrimmedNonEmptyString.make(input.avatarSeed),
      prompt: input.prompt,
      ...(Option.isSome(decodedModelSelection)
        ? { modelSelection: decodedModelSelection.value }
        : {}),
    });
    return { started: true, environmentId: this.machine.environmentId };
  }

  async deliverCloudMemoryNotice(input: {
    readonly owner: string;
    readonly memoryId: string;
    readonly revision: number;
    readonly event: "created" | "updated" | "archived" | "restored";
    readonly text: string;
    readonly excludeThreadId?: string | undefined;
    readonly scopedToProject: boolean;
    readonly allowedCheckouts?: ReadonlyArray<{
      readonly environmentId: string;
      readonly localProjectId: string;
    }>;
    readonly localProjectIds?: ReadonlyArray<string>;
    readonly repoCanonicalKey?: string | null;
    readonly repoCanonicalKeys?: ReadonlyArray<string>;
    readonly allowedThreadIds?: ReadonlyArray<string>;
    readonly orgForgeLogin?: string | null;
  }): Promise<number> {
    if (this.machine?.owner !== input.owner || !this.link.connected) return 0;
    const shell = await this.history(input.owner, "shell");
    if (!shell) return 0;
    const machineEnvId = this.machine.environmentId;
    const localProjectIds = new Set<string>(input.localProjectIds ?? []);
    if (machineEnvId && input.allowedCheckouts) {
      for (const checkout of input.allowedCheckouts) {
        if (checkout.environmentId === machineEnvId) {
          localProjectIds.add(checkout.localProjectId);
        }
      }
    }
    const repoCanonicalKeys = new Set<string>(input.repoCanonicalKeys ?? []);
    if (input.repoCanonicalKey) {
      repoCanonicalKeys.add(input.repoCanonicalKey);
    }
    const allowedThreadIds = input.allowedThreadIds ? new Set(input.allowedThreadIds) : undefined;
    const targets = syncedRunningThreadsForMemory(shell, {
      excludeThreadId: input.excludeThreadId,
      scopedToProject: input.scopedToProject,
      localProjectIds,
      repoCanonicalKeys,
      allowedThreadIds,
      orgForgeLogin: input.orgForgeLogin ?? null,
    });
    for (const target of targets) {
      this.link.deliver({
        id: `cloud-memory:${input.memoryId}:${input.revision}:${input.event}:${target.threadId}`,
        threadId: ThreadId.make(target.threadId),
        mode: "queue",
        text: input.text,
        policy: { event: "memory", runId: target.activeRunId },
        notice: {
          summary: "Dockyard 7 memory",
          outcome: "updated",
        },
      });
    }
    return targets.length;
  }

  async deliverCloudReviewNotice(input: {
    readonly owner: string;
    readonly threadId: string;
    readonly environmentId?: string | null;
    readonly deliveryKey: string;
    readonly text: string;
    readonly summary: string;
  }): Promise<boolean> {
    if (this.machine?.owner !== input.owner) return false;
    if (input.environmentId && this.machine.environmentId !== input.environmentId) return false;
    if (!this.hasThread(input.threadId)) return false;
    this.link.deliver({
      id: `cloud-review:${input.deliveryKey}`,
      threadId: ThreadId.make(input.threadId),
      mode: "queue",
      text: input.text,
      notice: {
        summary: input.summary,
        outcome: "updated",
      },
    });
    return true;
  }

  /** Call when threads of the owner entered or left a workstream. */
  async workstreamsChanged(owner: string, machineId?: string) {
    this.rememberMachineId(machineId);
    if (this.machine?.owner === owner) await this.workstreams.refresh();
  }

  /** Call when workstream watch holds for the owner on this machine changed. */
  async workstreamWatchesChanged(
    owner: string,
    machineId?: string,
  ): Promise<
    | {
        readonly ok: true;
        readonly seq: number;
        readonly holds: ReadonlyArray<{
          readonly threadId: string;
          readonly holds: ReadonlyArray<ThreadHold>;
        }>;
      }
    | { readonly ok: false; readonly retry: boolean }
  > {
    this.rememberMachineId(machineId);
    if (this.machine?.owner !== owner) return { ok: false, retry: false };
    const ok = await this.workstreams.refresh();
    // refreshOnce() already scheduled MachineDO's own durable retry alarm if OrgDO was unreachable.
    if (!ok) return { ok: false, retry: false };
    return {
      ok: true,
      seq: this.workstreams.holdsSeq(),
      holds: this.workstreams.syncHolds(),
    };
  }
  private hasThread(threadId: string) {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM revisions WHERE name=?", `thread:${threadId}`)
        .toArray().length > 0
    );
  }
  async integrationLocation(owner: string, threadId: string, hint?: string) {
    const machine = this.machine;
    if (
      !machine?.environmentId ||
      machine.owner !== owner ||
      (hint && hint !== machine.environmentId)
    )
      return null;
    const shell = await this.history(owner, "shell");
    const location = shell && syncedThreadLocation(shell, threadId);
    if (location?.environmentId)
      return { environmentId: location.environmentId, threadId: location.threadId, moved: true };
    if (!location && !this.hasThread(threadId)) return null;
    return {
      environmentId: machine.environmentId,
      threadId,
      moved: false,
      activeRunId: location?.activeRunId,
    };
  }

  queueIntegration(
    owner: string,
    linkId: string,
    id: string,
    environmentId: string,
    threadId: string,
    text: string,
    policy?: DeliveryPolicy,
  ) {
    if (this.machine?.owner !== owner || this.machine.environmentId !== environmentId) return false;
    this.link.deliver({
      id: `integration:${linkId}:${id}`,
      threadId: ThreadId.make(threadId),
      mode: "queue",
      text,
      ...(policy ? { policy } : {}),
      notice: {
        summary: policy
          ? {
              question: "Hotbed question",
              intervention: "Hotbed intervention",
              agent_message: "Hotbed agent message",
              memory: "Hotbed memory",
              agent: "Hotbed agent update",
              ci_failure: "Hotbed CI failure",
              launch: "Hotbed failure watch",
            }[policy.event]
          : "Hotbed notice",
        outcome: policy?.event === "ci_failure" ? "failed" : "updated",
      },
    });
    return true;
  }

  /** What a thread of this machine asks of the cloud. */
  async callFromThread(
    machineId: string,
    environmentId: string,
    call: CloudCall,
  ): Promise<CloudCallResult | null> {
    this.rememberMachineId(machineId);
    if (this.machine?.environmentId !== environmentId) return null;
    this.touchLastSeen();
    return this.questions.call(machineId, call);
  }
  /** This machine's environment, if it is the one with the thread. */
  locate(
    owner: string,
    target: { readonly environmentId?: string | undefined; readonly threadId: string },
  ) {
    const machine = this.machine;
    if (machine?.owner !== owner || !machine.environmentId) return null;
    const found =
      target.environmentId === undefined
        ? this.hasThread(target.threadId)
        : target.environmentId === machine.environmentId;
    return found ? machine.environmentId : null;
  }
  private async findMachine(target: {
    readonly environmentId?: string | undefined;
    readonly threadId: string;
  }) {
    const owner = this.machine?.owner;
    if (!owner) return null;
    const machines = await userProfileStub(this.env, owner).machineList();
    const found = await Promise.all(
      machines.map(async ({ id }) => {
        const environmentId = await machineStub(this.env, id).locate(owner, target);
        return environmentId === null ? null : { machineId: id, environmentId };
      }),
    );
    return found.find((machine) => machine !== null) ?? null;
  }
  async receiveQuestion(owner: string, question: QuestionHandover) {
    const machine = this.machine;
    if (machine?.owner !== owner) return null;
    if (this.link.protocol === null) {
      return { type: "outdated" as const, label: machine.label ?? "unnamed" };
    }
    this.questions.receive(question);
    return {
      type: "taken" as const,
      title: await this.threadTitle(owner, question.threadId),
    };
  }
  private async threadTitle(owner: string, threadId: string): Promise<string | null> {
    const shell = await this.history(owner, "shell");
    return shell === null ? null : syncedThreadTitle(shell, threadId);
  }
  async receiveQuestionNews(owner: string, questionId: string, news: QuestionNews) {
    if (this.machine?.owner !== owner) return;
    this.questions.receiveNews(questionId, news);
  }

  authorizeThreadUpload(
    machineId: string,
    environmentId: string,
    threadId: string,
  ): { readonly owner: string; readonly needsOverviewFacts: boolean } | null {
    this.rememberMachineId(machineId);
    const machine = this.machine;
    if (!machine || machine.environmentId !== environmentId) return null;
    this.touchLastSeen();
    return {
      owner: machine.owner,
      needsOverviewFacts: this.overviews.hasTrackedThread(threadId),
    };
  }

  recordThreadUpload(
    machineId: string,
    environmentId: string,
    name: string,
    revision: string,
    snapshotFacts?: SnapshotFacts | null,
  ): boolean {
    this.rememberMachineId(machineId);
    if (this.machine?.environmentId !== environmentId) return false;
    this.touchLastSeen();
    const sql = this.ctx.storage.sql;
    // Drain any legacy blob chunks stored in MachineDO before ThreadDO sharding rolled out.
    deleteHistoryEntryInChunks(sql, name);
    try {
      sql.exec("INSERT OR REPLACE INTO revisions VALUES(?,?)", name, revision);
    } catch (error) {
      if (!isSqliteStorageFullError(error)) throw error;
      pruneThreadHistory(sql, {
        targetChunks: Math.floor(MACHINE_HISTORY_MAX_THREAD_CHUNKS / 2),
        maxDeleteChunks: ALARM_HISTORY_PRUNE_MAX_CHUNKS,
        excludeName: name,
      });
      this.scheduleHistoryPrune();
      sql.exec("INSERT OR REPLACE INTO revisions VALUES(?,?)", name, revision);
    }
    if (name.startsWith("thread:") && snapshotFacts !== undefined) {
      this.overviews.uploadedThreadFacts(name.slice("thread:".length), snapshotFacts);
    }
    return true;
  }

  save(environmentId: string, name: string, revision: string, body: ArrayBuffer, keep?: string[]) {
    if (this.machine?.environmentId !== environmentId) return false;
    this.touchLastSeen();
    const sql = this.ctx.storage.sql;
    let changedProjects: ReturnType<typeof syncedShellProjects> | null = null;
    let seedKnownThreadsJson: string | null = null;
    let newThreadsForDefaultAccess: ReadonlyArray<SyncedListedThread> = [];
    let nextKnownThreadsJson: string | null = null;
    let changedThreadMetadata: ReadonlyArray<SyncedListedThread> | null = null;
    let nextThreadProjectsFingerprint: string | null = null;
    let shell: SyncedShell | null = null;
    if (name === "shell") {
      try {
        shell = parseSyncedShell(body);
      } catch {
        // Kept as it came, like an upload of a single thread.
      }
    }
    if (shell !== null) {
      try {
        const extracted = syncedShellProjects(shell);
        const fingerprint = JSON.stringify(extracted);
        const previous = sql
          .exec<{ revision: string }>(
            "SELECT revision FROM revisions WHERE name = '__projects_fingerprint'",
          )
          .toArray()[0]?.revision;
        if (previous !== fingerprint) {
          changedProjects = extracted;
        }
      } catch {
        changedProjects = null;
      }
      try {
        const listedThreads = syncedShellListedThreads(shell);
        const threadMetaFingerprint = JSON.stringify(listedThreads);
        const previousThreadMetaFingerprint = sql
          .exec<{ revision: string }>(
            "SELECT revision FROM revisions WHERE name = '__thread_projects_fingerprint_v1'",
          )
          .toArray()[0]?.revision;
        if (previousThreadMetaFingerprint !== threadMetaFingerprint) {
          changedThreadMetadata = listedThreads;
          nextThreadProjectsFingerprint = threadMetaFingerprint;
        }
        const currentIds = listedThreads.map((entry) => entry.threadId);
        const previousKnownRaw = sql
          .exec<{ revision: string }>(
            "SELECT revision FROM revisions WHERE name = '__known_threads_v1'",
          )
          .toArray()[0]?.revision;
        if (previousKnownRaw === undefined) {
          // First upload after deploy: record pre-existing threads without retroactively publishing them.
          seedKnownThreadsJson = JSON.stringify(currentIds);
        } else {
          const parsedKnown = JSON.parse(previousKnownRaw);
          const knownSet = new Set<string>(
            Array.isArray(parsedKnown)
              ? parsedKnown.filter((id): id is string => typeof id === "string")
              : [],
          );
          const discovered = listedThreads.filter((entry) => !knownSet.has(entry.threadId));
          const serializedIds = JSON.stringify(currentIds);
          if (discovered.length > 0) {
            newThreadsForDefaultAccess = discovered;
            nextKnownThreadsJson = serializedIds;
          } else if (serializedIds !== previousKnownRaw) {
            seedKnownThreadsJson = serializedIds;
          }
        }
      } catch {
        seedKnownThreadsJson = null;
        newThreadsForDefaultAccess = [];
        nextKnownThreadsJson = null;
        changedThreadMetadata = null;
        nextThreadProjectsFingerprint = null;
      }
    }
    if (name !== "shell") {
      if (body.byteLength === 0 || body.byteLength > MACHINE_HISTORY_MAX_THREAD_BYTES) {
        deleteHistoryEntryInChunks(sql, name);
        try {
          sql.exec("INSERT OR REPLACE INTO revisions VALUES(?,?)", name, revision);
        } catch (error) {
          if (!isSqliteStorageFullError(error)) throw error;
          pruneThreadHistory(sql, {
            targetChunks: Math.floor(MACHINE_HISTORY_MAX_THREAD_CHUNKS / 2),
            maxDeleteChunks: ALARM_HISTORY_PRUNE_MAX_CHUNKS,
            excludeName: name,
          });
          this.scheduleHistoryPrune();
          sql.exec("INSERT OR REPLACE INTO revisions VALUES(?,?)", name, revision);
        }
        return true;
      }
      let storeBody = true;
      const incomingChunks = historyChunkCountForBytes(body.byteLength);
      const otherChunks = totalThreadHistoryChunks(sql, name);
      if (otherChunks + incomingChunks > MACHINE_HISTORY_MAX_THREAD_CHUNKS) {
        const pruned = pruneThreadHistory(sql, {
          targetChunks: Math.max(0, MACHINE_HISTORY_MAX_THREAD_CHUNKS - incomingChunks),
          maxDeleteChunks: ALARM_HISTORY_PRUNE_MAX_CHUNKS,
          excludeName: name,
        });
        if (pruned.moreToPrune) {
          this.scheduleHistoryPrune();
          if (pruned.deletedChunks < incomingChunks) {
            storeBody = false;
          }
        }
      }
      const writeThread = (includeBody: boolean) => {
        this.ctx.storage.transactionSync(() => {
          sql.exec("DELETE FROM history WHERE name=?", name);
          if (includeBody) {
            for (let start = 0; start < body.byteLength; start += MACHINE_HISTORY_CHUNK_BYTES) {
              sql.exec(
                "INSERT INTO history VALUES(?,?,?)",
                name,
                start,
                body.slice(start, start + MACHINE_HISTORY_CHUNK_BYTES),
              );
            }
          }
          sql.exec("INSERT OR REPLACE INTO revisions VALUES(?,?)", name, revision);
        });
      };
      try {
        writeThread(storeBody);
      } catch (error) {
        if (!isSqliteStorageFullError(error)) throw error;
        pruneThreadHistory(sql, {
          targetChunks: Math.floor(MACHINE_HISTORY_MAX_THREAD_CHUNKS / 2),
          maxDeleteChunks: ALARM_HISTORY_PRUNE_MAX_CHUNKS,
          excludeName: name,
        });
        this.scheduleHistoryPrune();
        deleteHistoryEntryInChunks(sql, name);
        sql.exec("INSERT OR REPLACE INTO revisions VALUES(?,?)", name, revision);
      }
      if (name.startsWith("thread:")) {
        this.overviews.uploadedThread(name.slice("thread:".length), body);
      }
      return true;
    }

    if (keep) {
      const keys = new Set(keep);
      const removedThreadIds: string[] = [];
      for (const row of sql
        .exec<{ name: string }>(
          "SELECT name FROM revisions WHERE name <> 'shell' AND name <> '__projects_fingerprint' AND name <> '__known_threads_v1' AND name <> '__thread_projects_fingerprint_v1'",
        )
        .toArray()) {
        if (keys.has(row.name)) continue;
        deleteHistoryEntryInChunks(sql, row.name);
        sql.exec("DELETE FROM revisions WHERE name=?", row.name);
        if (row.name.startsWith("thread:")) {
          removedThreadIds.push(row.name.slice("thread:".length));
        }
      }
      const machineId = this.selfMachineId();
      const owner = this.machine?.owner;
      if (machineId && owner && this.env.THREAD_DO && removedThreadIds.length > 0) {
        this.ctx.waitUntil(
          Promise.all(
            removedThreadIds.map((threadId) =>
              Promise.resolve(threadStub(this.env, machineId, threadId)?.deleteThread(owner)).catch(
                () => undefined,
              ),
            ),
          ),
        );
      }
    }
    if (totalThreadHistoryChunks(sql) > MACHINE_HISTORY_MAX_THREAD_CHUNKS) {
      const shellChunks = historyChunkCountForBytes(body.byteLength);
      const pruned = pruneThreadHistory(sql, {
        targetChunks: MACHINE_HISTORY_MAX_THREAD_CHUNKS,
        maxDeleteChunks: Math.min(ALARM_HISTORY_PRUNE_MAX_CHUNKS, Math.max(shellChunks * 2, 32)),
      });
      if (pruned.moreToPrune) {
        this.scheduleHistoryPrune();
      }
    }
    const writeShell = () => {
      this.ctx.storage.transactionSync(() => {
        sql.exec("DELETE FROM history WHERE name=?", name);
        for (let start = 0; start < body.byteLength; start += MACHINE_HISTORY_CHUNK_BYTES) {
          sql.exec(
            "INSERT INTO history VALUES(?,?,?)",
            name,
            start,
            body.slice(start, start + MACHINE_HISTORY_CHUNK_BYTES),
          );
        }
        sql.exec("INSERT OR REPLACE INTO revisions VALUES(?,?)", name, revision);
        if (seedKnownThreadsJson !== null) {
          sql.exec(
            "INSERT OR REPLACE INTO revisions VALUES('__known_threads_v1', ?)",
            seedKnownThreadsJson,
          );
        }
      });
    };
    try {
      writeShell();
    } catch (error) {
      if (!isSqliteStorageFullError(error)) throw error;
      pruneThreadHistory(sql, {
        targetChunks: 0,
        maxDeleteChunks: CONSTRUCTOR_HISTORY_PRUNE_MAX_CHUNKS,
      });
      this.scheduleHistoryPrune();
      writeShell();
    }
    if (
      changedProjects !== null ||
      (newThreadsForDefaultAccess.length > 0 && nextKnownThreadsJson !== null) ||
      (changedThreadMetadata !== null && nextThreadProjectsFingerprint !== null)
    ) {
      this.ctx.waitUntil(
        this.syncShellToOrgs({
          environmentId,
          changedProjects,
          newThreadsForDefaultAccess,
          nextKnownThreadsJson,
          changedThreadMetadata,
          nextThreadProjectsFingerprint,
        }),
      );
    }
    if (shell !== null) this.overviews.uploadedShell(shell);
    return true;
  }

  async listThreadProjectBindings(owner: string): Promise<{
    readonly environmentId: string | null;
    readonly bindings: ReadonlyArray<SyncedThreadProjectBinding>;
  } | null> {
    const machine = this.machine;
    if (!machine || machine.owner !== owner) return null;
    const shell = await this.history(owner, "shell");
    if (!shell) {
      return { environmentId: machine.environmentId ?? null, bindings: [] };
    }
    try {
      return {
        environmentId: machine.environmentId ?? null,
        bindings: syncedShellThreadProjectBindings(shell),
      };
    } catch {
      return { environmentId: machine.environmentId ?? null, bindings: [] };
    }
  }

  async resolveThreadProjectBinding(
    owner: string,
    input: {
      readonly threadId?: string | null;
      readonly localProjectId?: string | null;
    },
  ): Promise<ThreadProjectRepoBinding | null> {
    const machine = this.machine;
    if (!machine || machine.owner !== owner) return null;
    const shell = await this.history(owner, "shell");
    if (!shell) {
      const cleanProjectId = input.localProjectId?.trim() || null;
      return cleanProjectId
        ? {
            localProjectId: cleanProjectId,
            repoCanonicalKey: null,
            repoFullName: null,
            projectKnown: false,
          }
        : null;
    }
    try {
      return syncedShellThreadOrProjectBinding(shell, input);
    } catch {
      return null;
    }
  }

  private async resolveActiveOrgProjectScopes(
    environmentId: string,
    ownerUserId: string,
    orgs: ReadonlyArray<{
      readonly orgId: string;
      readonly login?: string;
      readonly isPersonal?: boolean;
    }>,
  ) {
    const settled = await Promise.allSettled(
      orgs.map(async (org) => {
        const stub = orgStub(this.env, org.orgId);
        const scope =
          typeof stub.getMachineProjectScope === "function"
            ? await stub.getMachineProjectScope(environmentId, ownerUserId)
            : {
                isPersonal: Boolean(org.isPersonal),
                forgeLogin: org.login?.trim().toLowerCase() || null,
                projectRepoKeys: [] as ReadonlyArray<string>,
                manualLocalProjectIds: [] as ReadonlyArray<string>,
                hasAnyCheckoutsForMachine: false,
              };
        return { orgId: org.orgId, scope };
      }),
    );
    const allResolved = settled.every((result) => result.status === "fulfilled");
    const activeScopes = settled
      .filter(
        (
          result,
        ): result is PromiseFulfilledResult<{
          readonly orgId: string;
          readonly scope: {
            readonly isPersonal: boolean;
            readonly forgeLogin: string | null;
            readonly projectRepoKeys: ReadonlyArray<string>;
            readonly manualLocalProjectIds: ReadonlyArray<string>;
            readonly hasAnyCheckoutsForMachine: boolean;
          } | null;
        }> => result.status === "fulfilled" && result.value.scope !== null,
      )
      .map((result) => ({
        orgId: result.value.orgId,
        isPersonal: result.value.scope!.isPersonal,
        forgeLogin: result.value.scope!.forgeLogin?.trim().toLowerCase() || null,
        projectRepoKeys: new Set(result.value.scope!.projectRepoKeys),
        manualLocalProjectIds: new Set(result.value.scope!.manualLocalProjectIds),
        hasAnyCheckoutsForMachine: result.value.scope!.hasAnyCheckoutsForMachine,
      }));
    return { allResolved, activeScopes };
  }

  private routeThreadsByOrg(
    threads: ReadonlyArray<SyncedListedThread>,
    activeScopes: ReadonlyArray<OrgThreadProjectScope>,
  ): Map<string, SyncedListedThread[]> {
    const threadsByOrgId = new Map<string, SyncedListedThread[]>();
    for (const entry of threads) {
      const targetOrgId = resolveThreadTargetOrgId(entry, activeScopes);
      if (!targetOrgId) continue;
      const bucket = threadsByOrgId.get(targetOrgId) ?? [];
      bucket.push(entry);
      threadsByOrgId.set(targetOrgId, bucket);
    }
    return threadsByOrgId;
  }

  private async syncShellToOrgs(input: {
    readonly environmentId: string;
    readonly changedProjects: ReturnType<typeof syncedShellProjects> | null;
    readonly newThreadsForDefaultAccess: ReadonlyArray<SyncedListedThread>;
    readonly nextKnownThreadsJson: string | null;
    readonly changedThreadMetadata: ReadonlyArray<SyncedListedThread> | null;
    readonly nextThreadProjectsFingerprint: string | null;
  }): Promise<void> {
    const machine = this.machine;
    if (!machine || machine.environmentId !== input.environmentId) return;
    try {
      const profile = userProfileStub(this.env, machine.owner);
      const [user, orgs] = await Promise.all([profile.getProfile(), profile.listCachedOrgs()]);
      const ownerDisplayName = user?.displayName?.trim() || user?.login?.trim() || machine.owner;
      const ownerAvatarUrl = user?.avatarUrl ?? null;
      const { allResolved, activeScopes } = await this.resolveActiveOrgProjectScopes(
        input.environmentId,
        machine.owner,
        orgs,
      );
      if (!allResolved) return;

      const sharedForgeLogins = new Set(
        activeScopes
          .filter((scope) => !scope.isPersonal)
          .map((scope) => scope.forgeLogin)
          .filter((login): login is string => Boolean(login)),
      );
      const personalForgeLogins = new Set(
        activeScopes
          .filter((scope) => scope.isPersonal)
          .map((scope) => scope.forgeLogin)
          .filter((login): login is string => Boolean(login)),
      );

      if (input.changedProjects !== null) {
        const fingerprint = JSON.stringify(input.changedProjects);
        const results = await Promise.allSettled(
          activeScopes.map((scope) => {
            const scopedCheckouts = input.changedProjects!.filter((checkout) => {
              if (scope.manualLocalProjectIds.has(checkout.localProjectId)) return true;
              const repoOwner = repoOwnerNamespace(
                checkout.repoFullName,
                checkout.repoCanonicalKey,
              );
              if (!scope.isPersonal) {
                if (repoOwner && scope.forgeLogin && repoOwner === scope.forgeLogin) return true;
                if (repoOwner && personalForgeLogins.has(repoOwner)) return false;
                if (
                  checkout.repoCanonicalKey &&
                  scope.projectRepoKeys.has(checkout.repoCanonicalKey) &&
                  (!repoOwner ||
                    !sharedForgeLogins.has(repoOwner) ||
                    repoOwner === scope.forgeLogin)
                ) {
                  return true;
                }
                return false;
              }
              if (
                checkout.repoCanonicalKey &&
                scope.projectRepoKeys.has(checkout.repoCanonicalKey)
              ) {
                return true;
              }
              return !repoOwner || !sharedForgeLogins.has(repoOwner);
            });
            if (scopedCheckouts.length === 0 && !scope.hasAnyCheckoutsForMachine) {
              return Promise.resolve(0);
            }
            return orgStub(this.env, scope.orgId).syncMachineCloudProjects({
              environmentId: input.environmentId,
              machineLabel: machine.label,
              ownerUserId: machine.owner,
              ownerDisplayName,
              checkouts: scopedCheckouts,
            });
          }),
        );
        if (results.every((result) => result.status === "fulfilled")) {
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO revisions VALUES('__projects_fingerprint', ?)",
            fingerprint,
          );
        }
      }

      if (input.newThreadsForDefaultAccess.length > 0 && input.nextKnownThreadsJson !== null) {
        const threadsByOrgId = this.routeThreadsByOrg(
          input.newThreadsForDefaultAccess,
          activeScopes,
        );
        const results = await Promise.allSettled(
          [...threadsByOrgId.entries()].map(([orgId, scopedThreads]) =>
            orgStub(this.env, orgId).ensureDefaultThreadAccess({
              environmentId: input.environmentId,
              ownerUserId: machine.owner,
              ownerDisplayName,
              ownerAvatarUrl,
              threads: scopedThreads,
            }),
          ),
        );
        if (results.every((result) => result.status === "fulfilled")) {
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO revisions VALUES('__known_threads_v1', ?)",
            input.nextKnownThreadsJson,
          );
        }
      }

      if (input.changedThreadMetadata !== null && input.nextThreadProjectsFingerprint !== null) {
        const threadsByOrgId = this.routeThreadsByOrg(input.changedThreadMetadata, activeScopes);
        const results = await Promise.allSettled(
          [...threadsByOrgId.entries()].map(([orgId, scopedThreads]) =>
            orgStub(this.env, orgId).syncThreadProjectMetadata({
              environmentId: input.environmentId,
              ownerUserId: machine.owner,
              threads: scopedThreads,
            }),
          ),
        );
        if (results.every((result) => result.status === "fulfilled")) {
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO revisions VALUES('__thread_projects_fingerprint_v1', ?)",
            input.nextThreadProjectsFingerprint,
          );
        }
      }
    } catch {
      // Next shell upload retries automatically because unconfirmed fingerprints are not yet persisted.
    }
  }
  revisions(environmentId: string) {
    if (this.machine?.environmentId !== environmentId) return null;
    return Object.fromEntries(
      this.ctx.storage.sql
        .exec<{ name: string; revision: string }>(
          "SELECT * FROM revisions WHERE name <> '__projects_fingerprint' AND name <> '__known_threads_v1' AND name <> '__thread_projects_fingerprint_v1'",
        )
        .toArray()
        .map((r) => [r.name, r.revision]),
    );
  }
  private readLegacyHistory(name: string): Promise<ArrayBuffer> | null {
    const rows = this.ctx.storage.sql
      .exec<{ part: number; content: ArrayBuffer }>(
        "SELECT part, content FROM history WHERE name=? ORDER BY part",
        name,
      )
      .toArray();
    return rows.length && rows[0]!.part === 0
      ? new Blob(rows.map((row) => row.content)).arrayBuffer()
      : null;
  }

  history(owner: string, name: string): Promise<ArrayBuffer | null> | null {
    if (this.machine?.owner !== owner) return null;
    if (this.env.THREAD_DO && name.startsWith("thread:")) {
      const machineId = this.selfMachineId();
      if (machineId) {
        const stub = threadStub(this.env, machineId, name.slice("thread:".length));
        if (stub) {
          return (async () => {
            const sharded = await stub.getSnapshot(owner);
            if (sharded) return sharded;
            return this.readLegacyHistory(name);
          })();
        }
      }
    }
    return this.readLegacyHistory(name);
  }
  private call(op: string, payload: unknown, timeoutMs = 30000): Promise<Reply> {
    const ws = this.host;
    if (!ws || this.pending.size >= 128) return Promise.resolve({ status: 503 });
    const id = randomToken();
    return new Promise((resolve) => {
      const finish = (value: Reply) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ status: 504 }), timeoutMs);
      this.pending.set(id, finish);
      try {
        ws.send(JSON.stringify([op, id, payload]));
      } catch {
        finish({ status: 503 });
      }
    });
  }

  private async callPeerHttp(input: {
    readonly method: string;
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body: ReadableStream<Uint8Array> | null;
    readonly callerEnvironmentId: string;
    readonly callerLabel: string;
    readonly deadlineMs: number;
    readonly hostTimeoutMs: number;
    readonly signal?: AbortSignal;
  }): Promise<Reply> {
    const ws = this.host;
    if (!ws || this.pending.size >= 128) return { status: 503 };
    if (input.signal?.aborted) return { status: 499 };
    const id = randomToken();
    const cancelHost = () => {
      try {
        this.host?.send(JSON.stringify(["peer-http-cancel", id]));
      } catch {
        // Host socket may already be closed.
      }
    };
    const sendChunked = async (
      initialChunks: ReadonlyArray<Uint8Array>,
      reader: ReadableStreamDefaultReader<Uint8Array> | null,
    ): Promise<number | null> => {
      ws.send(
        JSON.stringify([
          "peer-http-start",
          id,
          {
            method: input.method,
            path: input.path,
            headers: input.headers,
            callerEnvironmentId: input.callerEnvironmentId,
            callerLabel: input.callerLabel,
            timeoutMs: input.hostTimeoutMs,
          },
        ]),
      );
      let total = 0;
      const emitBuffer = (buf: Uint8Array): boolean => {
        for (let offset = 0; offset < buf.byteLength; offset += PEER_HTTP_CHUNK_BYTES) {
          const end = Math.min(offset + PEER_HTTP_CHUNK_BYTES, buf.byteLength);
          const slice = buf.subarray(offset, end);
          total += slice.byteLength;
          if (total > PEER_HTTP_MAX_BODY_BYTES) return false;
          ws.send(JSON.stringify(["peer-http-chunk", id, encode(new Uint8Array(slice).buffer)]));
        }
        return true;
      };
      for (const chunk of initialChunks) {
        if (!emitBuffer(chunk)) return 413;
      }
      if (reader) {
        while (true) {
          if (input.signal?.aborted) return 499;
          const next = await reader.read();
          if (next.done) break;
          if (next.value && next.value.byteLength > 0 && !emitBuffer(next.value)) {
            return 413;
          }
        }
      }
      ws.send(JSON.stringify(["peer-http-end", id]));
      return null;
    };

    const replyPromise = new Promise<Reply>((resolve) => {
      let settled = false;
      const finish = (value: Reply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        resolve(value);
      };
      const onAbort = () => {
        cancelHost();
        finish({ status: 499 });
      };
      const timer = setTimeout(() => {
        cancelHost();
        finish({ status: 504 });
      }, input.deadlineMs);
      input.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, finish);
    });

    const failEarly = (status: number) => {
      const resolver = this.pending.get(id);
      if (resolver) resolver({ status });
      return { status };
    };

    try {
      if (!input.body) {
        ws.send(
          JSON.stringify([
            "peer-http",
            id,
            {
              method: input.method,
              path: input.path,
              headers: input.headers,
              body: null,
              callerEnvironmentId: input.callerEnvironmentId,
              callerLabel: input.callerLabel,
              timeoutMs: input.hostTimeoutMs,
            },
          ]),
        );
        return await replyPromise;
      }
      const reader = input.body.getReader();
      const buffered: Array<Uint8Array> = [];
      let bufferedBytes = 0;
      let streamed = false;
      try {
        while (true) {
          if (input.signal?.aborted) {
            await reader.cancel().catch(() => {});
            return failEarly(499);
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          buffered.push(value);
          bufferedBytes += value.byteLength;
          if (bufferedBytes > PEER_HTTP_CHUNK_BYTES) {
            streamed = true;
            const errStatus = await sendChunked(buffered, reader);
            if (errStatus !== null) {
              await reader.cancel().catch(() => {});
              cancelHost();
              return failEarly(errStatus);
            }
            break;
          }
        }
        if (!streamed) {
          let singleBody: ArrayBuffer | null = null;
          if (bufferedBytes > 0) {
            const combined = new Uint8Array(bufferedBytes);
            let offset = 0;
            for (const part of buffered) {
              combined.set(part, offset);
              offset += part.byteLength;
            }
            singleBody = combined.buffer;
          }
          ws.send(
            JSON.stringify([
              "peer-http",
              id,
              {
                method: input.method,
                path: input.path,
                headers: input.headers,
                body: singleBody ? encode(singleBody) : null,
                callerEnvironmentId: input.callerEnvironmentId,
                callerLabel: input.callerLabel,
                timeoutMs: input.hostTimeoutMs,
              },
            ]),
          );
        }
      } finally {
        reader.releaseLock();
      }
      return await replyPromise;
    } catch {
      cancelHost();
      return failEarly(503);
    }
  }
  async issueCredential(owner: string, thumbprint: string) {
    if (this.machine?.owner !== owner) return null;
    return this.call("connect", thumbprint);
  }
  async dispatchCollaboratorPrompt(input: {
    ownerUserId: string;
    ownerDisplayName: string;
    threadId: string;
    actingUserId: string;
    actingDisplayName: string;
    actingLogin: string | null;
    actingAvatarUrl: string | null;
    text: string;
  }) {
    if (input.actingUserId !== input.ownerUserId) {
      return {
        ok: false as const,
        status: 403,
        error: "Only the thread owner can send prompts to this session.",
      };
    }
    if (this.machine?.owner !== input.ownerUserId) {
      return { ok: false as const, status: 404, error: "Machine not found." };
    }
    const formatted = formatCollaboratorPromptText({
      rawText: input.text,
      isOwner: true,
      displayName: input.actingDisplayName,
      login: input.actingLogin,
      ownerDisplayName: input.ownerDisplayName,
    });
    if (!formatted) {
      return {
        ok: false as const,
        status: 400,
        error: "Prompt text must be non-empty and under 32,000 characters.",
      };
    }
    const cleanUserId = input.actingUserId.trim().slice(0, 128) || "user";
    const cleanDisplayName = input.actingDisplayName.trim().slice(0, 128) || cleanUserId;
    const cleanAvatarUrl = input.actingAvatarUrl?.trim().slice(0, 2048) || null;
    const author = {
      userId: cleanUserId,
      displayName: cleanDisplayName,
      ...(cleanAvatarUrl ? { avatarUrl: cleanAvatarUrl } : {}),
      text: formatted.displayText,
    };
    const prompt = { threadId: input.threadId, text: formatted.agentText, author };
    if (this.link.protocol === null) return this.promptOutdatedMachine(prompt);
    const result = await this.prompts.send(prompt);
    switch (result.type) {
      case "delivered":
      case "waiting":
        return { ok: true as const, waiting: result.type === "waiting" };
      case "full":
        return {
          ok: false as const,
          status: 429,
          error: "Too many prompts already wait for this thread.",
        };
      case "failed":
        return {
          ok: false as const,
          status: 409,
          error:
            result.failure === "moved"
              ? "This thread moved to another machine."
              : "This thread no longer takes messages.",
        };
    }
  }
  /** A machine whose T3 Code is from before the threads connection takes prompts only while online. */
  private async promptOutdatedMachine(prompt: {
    readonly threadId: string;
    readonly text: string;
    readonly author: MessageAuthorAttribution;
  }) {
    if (!this.host) {
      return {
        ok: false as const,
        status: 503,
        error: "The thread owner's machine is currently offline.",
      };
    }
    const reply = await this.call("collab-prompt", prompt);
    return reply.status === 200
      ? { ok: true as const, waiting: false }
      : {
          ok: false as const,
          status: reply.status || 502,
          error: reply.error ?? "Failed to send prompt to the owner's machine.",
        };
  }
  /** Takes back a prompt that waits for the machine, or dismisses one that was not delivered. */
  cancelPrompt(owner: string, threadId: string, promptId: string): boolean {
    return this.machine?.owner === owner && this.prompts.cancel(threadId, promptId);
  }
  private showWaitingPrompts(threadId: string, socket?: WebSocket) {
    const owner = this.machine?.owner;
    const frame: WaitingPrompts = {
      type: "waiting-prompts",
      prompts: this.prompts.waiting(threadId),
    };
    for (const ws of socket ? [socket] : this.ctx.getWebSockets(`collab-thread:${threadId}`)) {
      const attachment: unknown = ws.deserializeAttachment();
      if (!isCollabAttachment(attachment) || attachment.userId !== owner) continue;
      try {
        ws.send(JSON.stringify(frame));
      } catch {
        // A closing socket gets the list again when it returns.
      }
    }
  }
  revokeCollabSessionSockets(sessionId: string, userId: string) {
    const host = this.host;
    for (const ws of this.ctx.getWebSockets(`collab-session:${sessionId}`)) {
      const att: unknown = ws.deserializeAttachment();
      if (!isCollabAttachment(att)) continue;
      if (userId && att.userId !== userId) continue;
      try {
        ws.close(4401, "Session revoked");
      } catch {
        // Ignore close errors on already-closing sockets.
      }
      if (host) {
        try {
          host.send(JSON.stringify(["collab-close", att.id]));
        } catch {
          // Ignore send errors on closing host socket.
        }
      }
    }
  }

  revokeCollabThreadAccess(input: {
    ownerUserId: string;
    threadId: string;
    allowedUserIds?: ReadonlyArray<string> | null;
    revokeAll?: boolean;
  }) {
    if (this.machine?.owner !== input.ownerUserId) return;
    const host = this.host;
    for (const ws of this.ctx.getWebSockets(`collab-thread:${input.threadId}`)) {
      const att: unknown = ws.deserializeAttachment();
      if (!isCollabAttachment(att)) continue;
      if (att.userId === input.ownerUserId) continue;
      const shouldRevoke =
        Boolean(input.revokeAll) ||
        (Array.isArray(input.allowedUserIds) && !input.allowedUserIds.includes(att.userId));
      if (!shouldRevoke) continue;
      try {
        ws.send(
          JSON.stringify({
            type: "revoked",
            reason: "Thread access was revoked by the owner.",
          }),
        );
      } catch {
        // Ignore send errors on already closing sockets.
      }
      try {
        ws.close(4003, "Access revoked");
      } catch {
        // Ignore close errors.
      }
      try {
        host?.send(JSON.stringify(["collab-close", att.id]));
      } catch {
        // Ignore host send errors.
      }
    }
  }
  override async fetch(request: Request) {
    const url = new URL(request.url);
    const machine = this.machine;
    if (!machine) return new Response(null, { status: 404 });
    if (url.hostname === "threads.internal") {
      this.rememberMachineId(request.headers.get("X-D7-Machine-Id"));
      if (machine.environmentId !== url.searchParams.get("id")) {
        return new Response(null, { status: 409 });
      }
      this.touchLastSeen();
      return this.link.accept();
    }
    if (url.hostname === "host.internal") {
      this.rememberMachineId(request.headers.get("X-D7-Machine-Id"));
      const id = url.searchParams.get("id");
      if (!id || (machine.environmentId && machine.environmentId !== id))
        return new Response(null, { status: 409 });
      const label = url.searchParams.get("label") || id;
      this.ctx.storage.sql.exec("UPDATE machine SET environmentId=?, label=?", id, label);
      const reportedPeerAccess = url.searchParams.get("peerAccess");
      if (reportedPeerAccess !== null) {
        this.writePeerAccessSync(reportedPeerAccess);
      }
      this.touchLastSeen(true);
      for (const ws of this.ctx.getWebSockets()) {
        if (this.link.owns(ws)) continue;
        try {
          ws.close(4001, "Host reconnecting");
        } catch {
          // Ignore close errors on already-closing sockets.
        }
      }
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], ["host"]);
      this.notifyOrgsConnectivity(true, { kind: "host", environmentId: id, label });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (url.hostname === "peer.internal") {
      const ownerUserId = request.headers.get("X-D7-Owner-User-Id")?.trim() ?? "";
      const callerEnvironmentId = request.headers.get("X-D7-Peer-Environment-Id")?.trim() ?? "";
      const callerLabel =
        decodeHeaderValue(request.headers.get("X-D7-Peer-Label")).trim() || callerEnvironmentId;
      if (!ownerUserId || machine.owner !== ownerUserId) {
        return new Response(null, { status: 403 });
      }
      if (!callerEnvironmentId) {
        return new Response(null, { status: 400 });
      }
      if (!isAllowedPeerPath(url.pathname, request.method)) {
        return new Response(null, { status: 404 });
      }
      const host = this.host;
      if (!host) {
        return Response.json({ error: "peer_offline" }, { status: 503 });
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of request.headers) {
        if (PEER_REQUEST_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
      }
      const path = url.pathname + url.search;
      if (url.pathname === "/api/links/thread/stream") {
        if (this.peerStreams.size >= MAX_PEER_STREAMS) {
          return Response.json({ error: "too_many_peer_streams" }, { status: 429 });
        }
        const streamId = randomToken();
        let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
        let streamClosed = false;
        const closeStream = (error?: Error) => {
          if (streamClosed) return;
          streamClosed = true;
          const entry = this.peerStreams.get(streamId);
          if (entry) {
            clearTimeout(entry.headTimer);
            this.peerStreams.delete(streamId);
          }
          try {
            if (error) streamController?.error(error);
            else streamController?.close();
          } catch {
            // Stream already closed or errored.
          }
        };
        const notifyHostClose = () => {
          try {
            this.host?.send(JSON.stringify(["peer-stream-close", streamId]));
          } catch {
            // Host socket may already be closed.
          }
        };
        const readable = new ReadableStream<Uint8Array>(
          {
            start: (controller) => {
              streamController = controller;
            },
            cancel: () => {
              closeStream();
              notifyHostClose();
            },
          },
          new ByteLengthQueuingStrategy({ highWaterMark: PEER_STREAM_MAX_QUEUED_BYTES }),
        );
        const head = await new Promise<{
          status: number;
          headers?: Record<string, string>;
          body?: string;
        }>((resolveHead) => {
          const headTimer = setTimeout(() => {
            const entry = this.peerStreams.get(streamId);
            if (entry && !entry.headSettled) {
              entry.headSettled = true;
              resolveHead({ status: 504 });
              closeStream();
              notifyHostClose();
            }
          }, PEER_STREAM_HEAD_TIMEOUT_MS);
          this.peerStreams.set(streamId, {
            resolveHead,
            headSettled: false,
            headTimer,
            enqueue: (chunk) => {
              if (streamClosed) return;
              const desired = streamController?.desiredSize ?? 0;
              if (desired <= 0) {
                closeStream(new Error("peer_stream_backpressure"));
                notifyHostClose();
                return;
              }
              try {
                streamController?.enqueue(chunk);
              } catch {
                closeStream();
                notifyHostClose();
              }
            },
            close: () => closeStream(),
          });
          try {
            host.send(
              JSON.stringify([
                "peer-stream-open",
                streamId,
                { path, headers, callerEnvironmentId, callerLabel },
              ]),
            );
          } catch {
            const entry = this.peerStreams.get(streamId);
            if (entry && !entry.headSettled) {
              entry.headSettled = true;
              resolveHead({ status: 503 });
            }
            closeStream();
          }
        });
        if (head.status !== 200) {
          closeStream();
          return new Response(
            head.body ? Uint8Array.from(atob(head.body), (c) => c.charCodeAt(0)) : null,
            { status: head.status, headers: head.headers ?? {} },
          );
        }
        return new Response(readable, { status: head.status, headers: head.headers ?? {} });
      }
      const declaredLength = Number(request.headers.get("content-length") ?? "");
      if (Number.isFinite(declaredLength) && declaredLength > PEER_HTTP_MAX_BODY_BYTES) {
        return new Response(null, { status: 413 });
      }
      const deadlineMs =
        url.pathname === "/.well-known/t3/environment"
          ? PEER_PROBE_TIMEOUT_MS
          : PEER_HTTP_TIMEOUT_MS;
      const hostTimeoutMs = Math.max(1_000, deadlineMs - 5_000);
      const reply = await this.callPeerHttp({
        method: request.method,
        path,
        headers,
        body: request.body,
        callerEnvironmentId,
        callerLabel,
        deadlineMs,
        hostTimeoutMs,
        signal: request.signal,
      });
      return new Response(
        reply.body ? Uint8Array.from(atob(reply.body), (c) => c.charCodeAt(0)) : null,
        { status: reply.status, headers: reply.headers ?? {} },
      );
    }
    if (url.hostname === "collab.internal") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response(null, { status: 426 });
      }
      const threadId = request.headers.get("X-D7-Thread-Id")?.trim() ?? "";
      const ownerUserId = request.headers.get("X-D7-Owner-User-Id")?.trim() ?? "";
      const ownerDisplayName =
        decodeHeaderValue(request.headers.get("X-D7-Owner-Display-Name")).trim() || ownerUserId;
      const rawRole = request.headers.get("X-D7-Role")?.trim() ?? "";
      const userId = request.headers.get("X-D7-User-Id")?.trim() ?? "";
      const orgId = request.headers.get("X-D7-Org-Id")?.trim() ?? "";
      const sessionId = request.headers.get("X-D7-Session-Id")?.trim() || undefined;
      if (!threadId || !ownerUserId || !userId || !orgId || !isCollabRole(rawRole)) {
        return new Response(null, { status: 400 });
      }
      if (machine.owner !== ownerUserId) {
        return new Response(null, { status: 403 });
      }
      if (this.ctx.getWebSockets("collab").length >= MAX_COLLAB_SOCKETS) {
        return new Response(null, { status: 429 });
      }
      const pair = new WebSocketPair();
      const collabId = randomToken();
      const attachment: CollabSocketAttachment = {
        kind: "collab",
        id: collabId,
        threadId,
        userId,
        orgId,
        ...(sessionId ? { sessionId } : {}),
        role: rawRole,
        ownerUserId,
        ownerDisplayName,
      };
      this.ctx.acceptWebSocket(pair[1], [
        "collab",
        collabId,
        `collab-thread:${threadId}`,
        ...(sessionId ? [`collab-session:${sessionId}`] : []),
      ]);
      pair[1].serializeAttachment(attachment);
      const liveHost = this.host;
      pair[1].send(
        JSON.stringify({
          type: "meta",
          live: Boolean(liveHost),
          threadId,
          environmentId: machine.environmentId,
          machineLabel: machine.label,
          ownerUserId,
          ownerDisplayName,
          role: rawRole,
        }),
      );
      this.showWaitingPrompts(threadId, pair[1]);
      if (liveHost) {
        liveHost.send(JSON.stringify(["collab-open", collabId, threadId]));
      } else {
        const cached = await this.history(ownerUserId, `thread:${threadId}`);
        if (cached) {
          try {
            const snapshot = JSON.parse(new TextDecoder().decode(cached)) as unknown;
            pair[1].send(JSON.stringify({ type: "cached-snapshot", snapshot }));
          } catch {
            // Ignore malformed cached thread history JSON.
          }
        }
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const host = this.host;
    if (!host) return new Response(null, { status: 503 });
    const path = url.pathname + url.search;
    const isSidePanel = url.pathname.startsWith(`${SIDE_PANEL_PAGE_ROUTE_PREFIX}/`);
    if (
      (url.pathname === "/ws" || isSidePanel) &&
      request.headers.get("Upgrade")?.toLowerCase() === "websocket"
    ) {
      const pair = new WebSocketPair();
      const id = randomToken();
      this.ctx.acceptWebSocket(pair[1], [id]);
      pair[1].serializeAttachment(id);
      if (!isSidePanel) {
        host.send(JSON.stringify(["open", id, path]));
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      const offered = request.headers.get("Sec-WebSocket-Protocol");
      const protocols = offered?.split(",").map((protocol) => protocol.trim()) ?? [];
      host.send(JSON.stringify(["open", id, { path, protocols }]));
      return new Response(null, {
        status: 101,
        webSocket: pair[0],
        // The browser ends a connection that takes none of the protocols it offers.
        headers: protocols[0] ? { "Sec-WebSocket-Protocol": protocols[0] } : {},
      });
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of request.headers) {
      if (isSidePanel ? !EDGE_REQUEST_HEADER.test(k) : API_REQUEST_HEADERS.has(k)) headers[k] = v;
    }
    const body = request.body ? await request.arrayBuffer() : null;
    if (body && body.byteLength > 16 * 1024 * 1024) return new Response(null, { status: 413 });
    const reply = await this.call("http", {
      method: request.method,
      path,
      headers,
      body: body ? encode(body) : null,
    });
    return new Response(
      reply.body ? Uint8Array.from(atob(reply.body), (c) => c.charCodeAt(0)) : null,
      { status: reply.status, headers: reply.headers ?? {} },
    );
  }
  override webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (this.link.owns(ws)) {
      this.touchLastSeen();
      this.link.receive(ws, raw);
      return;
    }
    const attachment: unknown = ws.deserializeAttachment();
    if (typeof attachment === "string") {
      this.host?.send(
        JSON.stringify([
          typeof raw === "string" ? "text" : "bytes",
          attachment,
          typeof raw === "string" ? raw : encode(raw),
        ]),
      );
      return;
    }
    if (isCollabAttachment(attachment)) {
      if (typeof raw === "string") {
        if (raw === '{"type":"ping"}') {
          ws.send('{"type":"pong"}');
        } else {
          try {
            const parsed = JSON.parse(raw) as { type?: unknown };
            if (parsed?.type === "ping") {
              ws.send('{"type":"pong"}');
            }
          } catch {
            // Ignore non-JSON or unknown client frames.
          }
        }
      }
      return;
    }
    if (ws !== this.host || typeof raw !== "string") return;
    this.touchLastSeen();
    const [op, id, value] = JSON.parse(raw) as [string, string, string];
    if (op === "reply") {
      this.pending.get(id)?.(JSON.parse(value) as Reply);
      return;
    }
    if (op === "peer-access") {
      this.writePeerAccessSync(value);
      return;
    }
    if (op === "peer-stream-head") {
      const entry = this.peerStreams.get(id);
      if (entry && !entry.headSettled) {
        entry.headSettled = true;
        clearTimeout(entry.headTimer);
        try {
          const parsed = JSON.parse(value) as {
            status?: number;
            headers?: Record<string, string>;
            body?: string;
          };
          entry.resolveHead({
            status: typeof parsed.status === "number" ? parsed.status : 502,
            ...(parsed.headers ? { headers: parsed.headers } : {}),
            ...(typeof parsed.body === "string" ? { body: parsed.body } : {}),
          });
        } catch {
          entry.resolveHead({ status: 502 });
          entry.close();
        }
      }
      return;
    }
    if (op === "peer-stream-chunk") {
      const entry = this.peerStreams.get(id);
      if (entry && typeof value === "string") {
        entry.enqueue(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
      }
      return;
    }
    if (op === "peer-stream-close") {
      const entry = this.peerStreams.get(id);
      if (entry) {
        if (!entry.headSettled) {
          entry.headSettled = true;
          clearTimeout(entry.headTimer);
          entry.resolveHead({ status: 503 });
        }
        entry.close();
      }
      return;
    }
    if (op === "ping") {
      ws.send('["pong"]');
      return;
    }
    const client = this.ctx.getWebSockets(id)[0];
    if (!client || client === ws) return;
    if (op === "collab-event") {
      if (isCollabAttachment(client.deserializeAttachment())) {
        client.send(value);
      }
      return;
    }
    if (op === "collab-close") {
      if (isCollabAttachment(client.deserializeAttachment())) {
        if (typeof value === "string" && value.length > 0) {
          try {
            client.send(JSON.stringify({ type: "error", message: value }));
          } catch {
            // Ignore send errors on closing socket.
          }
          client.close(4004, value.slice(0, 100));
        } else {
          client.close(1000);
        }
      }
      return;
    }
    if (op === "close") client.close(1000);
    else if (op === "text") client.send(value);
    else if (op === "bytes") client.send(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
  }
  private handleHostDisconnect(closedWs: WebSocket) {
    const machine = this.machine;
    if (machine) {
      this.touchLastSeen(true);
    }
    this.notifyOrgsConnectivity(false, {
      kind: "host",
      environmentId: machine?.environmentId ?? null,
      label: machine?.label ?? null,
    });
    for (const client of this.ctx.getWebSockets()) {
      if (client === closedWs || this.link.owns(client)) continue;
      const attachment: unknown = client.deserializeAttachment();
      if (isCollabAttachment(attachment)) {
        const ownerUserId = attachment.ownerUserId || machine?.owner || "";
        const ownerDisplayName = attachment.ownerDisplayName || ownerUserId;
        const role: CollabRole = isCollabRole(attachment.role) ? attachment.role : "view";
        try {
          client.send(
            JSON.stringify({
              type: "meta",
              live: false,
              threadId: attachment.threadId,
              environmentId: machine?.environmentId ?? null,
              machineLabel: machine?.label ?? null,
              ownerUserId,
              ownerDisplayName,
              role,
            }),
          );
        } catch {
          try {
            client.close(4001, "Machine offline");
          } catch {
            // Ignore close errors on already-closing collab sockets.
          }
        }
        continue;
      }
      try {
        client.close(4001, "Machine offline");
      } catch {
        // Ignore close errors on already-closing sockets.
      }
    }
    for (const finish of this.pending.values()) {
      finish({ status: 503 });
    }
    this.pending.clear();
    for (const entry of this.peerStreams.values()) {
      if (!entry.headSettled) {
        entry.headSettled = true;
        clearTimeout(entry.headTimer);
        entry.resolveHead({ status: 503 });
      }
      entry.close();
    }
    this.peerStreams.clear();
  }
  private handleSocketDisconnect(ws: WebSocket) {
    if (this.link.owns(ws)) {
      const hasOtherLiveThreads = this.ctx
        .getWebSockets("threads")
        .some((socket) => socket !== ws && socket.readyState === 1);
      if (!hasOtherLiveThreads) {
        if (this.machine) {
          this.touchLastSeen(true);
        }
        this.notifyOrgsConnectivity(false, { kind: "threads" });
      }
      return;
    }
    const isHostTag = this.ctx.getTags(ws).includes("host");
    if (isHostTag) {
      const hasOtherLiveHost = this.ctx
        .getWebSockets("host")
        .some((socket) => socket !== ws && socket.readyState === 1);
      if (!hasOtherLiveHost) {
        this.handleHostDisconnect(ws);
      }
      return;
    }
    const attachment: unknown = ws.deserializeAttachment();
    if (typeof attachment === "string") {
      try {
        this.host?.send(JSON.stringify(["close", attachment]));
      } catch {
        // Ignore host send errors on closing sockets.
      }
    } else if (isCollabAttachment(attachment)) {
      try {
        this.host?.send(JSON.stringify(["collab-close", attachment.id]));
      } catch {
        // Ignore host send errors on closing sockets.
      }
    } else if (
      !this.ctx.getWebSockets("host").some((socket) => socket !== ws && socket.readyState === 1)
    ) {
      this.handleHostDisconnect(ws);
    }
  }
  override webSocketClose(ws: WebSocket) {
    this.handleSocketDisconnect(ws);
  }
  override webSocketError(ws: WebSocket) {
    this.handleSocketDisconnect(ws);
  }
}
function encode(body: ArrayBuffer) {
  const bytes = new Uint8Array(body);
  let raw = "";
  for (let i = 0; i < bytes.length; i += 32768)
    raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(raw);
}
