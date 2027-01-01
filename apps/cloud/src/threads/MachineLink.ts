import {
  type CloudFrame,
  CloudFrameJson,
  type Delivery,
  Delivery as DeliverySchema,
  type DeliveryOutcome,
  type DescribedThread,
  DOCKYARD_PROTOCOL_VERSION,
  DOCKYARD_THREADS_PING,
  DOCKYARD_THREADS_PONG,
  type MachineFrame,
  MachineFrameJson,
  RetireCoordinator,
  SettleThread,
  StartCoordinator,
  ThreadState,
  WORKSTREAM_PR_PREFIX,
} from "@t3tools/contracts/dockyardProtocol";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadHold } from "@t3tools/contracts/threadHold";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { SqlMigration } from "../db/migrate.ts";

const SOCKET_TAG = "threads";

const encodeFrame = Schema.encodeSync(CloudFrameJson);
const decodeFrame = Schema.decodeUnknownOption(MachineFrameJson);
const DeliveryJson = Schema.fromJsonString(
  Schema.Union([DeliverySchema, RetireCoordinator, StartCoordinator, SettleThread]),
);
const encodeDelivery = Schema.encodeSync(DeliveryJson);
const decodeDelivery = Schema.decodeUnknownSync(DeliveryJson);
const ThreadStateJson = Schema.fromJsonString(ThreadState);
const encodeState = Schema.encodeSync(ThreadStateJson);
const decodeState = Schema.decodeUnknownSync(ThreadStateJson);

export const machineLinkMigration: SqlMigration = {
  id: "004_machine_link",
  statements: [
    `CREATE TABLE IF NOT EXISTS deliveries (
      position INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      body TEXT NOT NULL
    )`,
    "CREATE TABLE IF NOT EXISTS machine_protocol (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS reports (thread_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL, state TEXT NOT NULL)",
  ],
};

export type ThreadReport = Extract<MachineFrame, { readonly type: "report" }>;

/** The features above the link: which threads they follow and hold, and what they do with news. */
export interface MachineLinkUser {
  readonly followedThreads: () => ReadonlyArray<string>;
  /** Those of the followed threads whose reports should also say what the thread is about. */
  readonly describedThreads: () => ReadonlyArray<DescribedThread>;
  /** The machine is back, and has been told what to do. */
  readonly connected: () => void;
  readonly holds: () => ReadonlyArray<{ threadId: string; holdIds: ReadonlyArray<string> }>;
  readonly syncHolds?: () => ReadonlyArray<{
    readonly threadId: string;
    readonly holds: ReadonlyArray<ThreadHold>;
  }>;
  readonly syncHoldsSeq?: () => number;
  readonly authorize?: (
    delivery: Delivery,
    defer?: boolean,
  ) => Promise<boolean | number> | undefined;
  readonly confirm?: (delivery: Delivery, outcome: DeliveryOutcome) => Promise<void> | undefined;
  readonly delivered: (delivery: Delivery, outcome: DeliveryOutcome) => void;
  readonly coordinatorStartAccepted?: (frame: StartCoordinator) => void;
  readonly coordinatorStartRefused?: (
    frame: StartCoordinator,
    reason: string,
  ) => Promise<void> | undefined;
  readonly reported: (report: ThreadReport) => void;
  readonly released: (threadId: string, holdIds: ReadonlyArray<string>) => void;
}

/**
 * A linked machine as the cloud reaches it: messages for its threads, kept until it confirms them,
 * and what the threads that matter are doing. Knows nothing of the features that use it.
 */
export class MachineLink {
  private readonly ctx: DurableObjectState;
  private readonly user: MachineLinkUser;
  constructor(ctx: DurableObjectState, user: MachineLinkUser) {
    this.ctx = ctx;
    this.user = user;
  }

  private get sql() {
    return this.ctx.storage.sql;
  }

  accept(): Response {
    // Answered by the runtime, so a quiet machine does not keep this object awake.
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(DOCKYARD_THREADS_PING, DOCKYARD_THREADS_PONG),
    );
    for (const socket of this.ctx.getWebSockets(SOCKET_TAG)) socket.close(4001, "Reconnecting");
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [SOCKET_TAG]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  owns(socket: WebSocket): boolean {
    return this.ctx.getTags(socket).includes(SOCKET_TAG);
  }

  /** The socket of a machine that has said hello, so frames never overtake the welcome. */
  private get ready() {
    return this.ctx
      .getWebSockets(SOCKET_TAG)
      .find((socket) => socket.readyState === 1 && socket.deserializeAttachment() === "ready");
  }

  /** What the machine last spoke, online or not. Null for a T3 Code from before this connection. */
  get protocol(): number | null {
    return (
      this.sql.exec<{ version: number }>("SELECT version FROM machine_protocol").toArray()[0]
        ?.version ?? null
    );
  }

  get connected(): boolean {
    return this.ready !== undefined;
  }

  private send(frame: CloudFrame) {
    try {
      this.ready?.send(encodeFrame(frame));
    } catch {
      // A closing socket: the machine asks for everything again when it returns.
    }
  }

  receive(socket: WebSocket, raw: string | ArrayBuffer): void {
    const frame = Option.getOrNull(decodeFrame(raw));
    if (frame === null) return;
    switch (frame.type) {
      case "hello": {
        socket.serializeAttachment("ready");
        this.sql.exec("INSERT OR REPLACE INTO machine_protocol VALUES (1, ?)", frame.protocol);
        const supportsSyncHolds = frame.protocol >= 4;
        const syncHolds = supportsSyncHolds ? (this.user.syncHolds?.() ?? []) : [];
        const mergedHolds = new Map<string, Set<string>>();
        for (const { threadId, holdIds } of this.user.holds()) {
          const set = mergedHolds.get(threadId) ?? new Set<string>();
          for (const id of holdIds) set.add(id);
          mergedHolds.set(threadId, set);
        }
        for (const { threadId, holds } of syncHolds) {
          const set = mergedHolds.get(threadId) ?? new Set<string>();
          for (const hold of holds) set.add(hold.id);
          mergedHolds.set(threadId, set);
        }
        this.send({
          type: "welcome",
          protocol: DOCKYARD_PROTOCOL_VERSION,
          follow: this.user.followedThreads().map((id) => ThreadId.make(id)),
          describe: this.user.describedThreads(),
          holds: [...mergedHolds].map(([threadId, holdIds]) => ({
            threadId: ThreadId.make(threadId),
            holdIds: [...holdIds],
          })),
          ...(supportsSyncHolds
            ? {
                syncHolds: syncHolds.map(({ threadId, holds }) => ({
                  threadId: ThreadId.make(threadId),
                  holds: [...holds],
                })),
                ...(this.user.syncHoldsSeq ? { syncHoldsSeq: this.user.syncHoldsSeq() } : {}),
              }
            : {}),
          now: new Date(Date.now()).toISOString(),
        });
        for (const { thread_id } of this.sql
          .exec<{ thread_id: string }>("SELECT DISTINCT thread_id FROM deliveries")
          .toArray()) {
          this.sendNext(thread_id);
        }
        this.user.connected();
        return;
      }
      case "availability": {
        if (socket !== this.ready || (this.protocol ?? 0) < 2) return;
        const row = this.sql
          .exec<{ body: string }>("SELECT body FROM deliveries WHERE id=?", frame.deliveryId)
          .toArray()[0];
        if (!row) return;
        const delivery = decodeDelivery(row.body);
        if ("policy" in delivery && delivery.policy) this.dispatch(socket, delivery, !frame.ready);
        return;
      }
      case "delivered": {
        const row = this.sql
          .exec<{ body: string }>("SELECT body FROM deliveries WHERE id=?", frame.deliveryId)
          .toArray()[0];
        if (!row) return;
        const delivery = decodeDelivery(row.body);
        if ("type" in delivery) {
          if (delivery.type === "start-coordinator" && frame.outcome.type === "refused") {
            const cleanup = this.user.coordinatorStartRefused?.(delivery, frame.outcome.reason);
            if (cleanup) {
              this.after(
                socket,
                cleanup.then(() => {
                  this.remove(delivery.id);
                }),
              );
              return;
            }
          }
          if (delivery.type === "start-coordinator" && frame.outcome.type === "accepted") {
            const removed = this.remove(delivery.id);
            if (removed) this.user.coordinatorStartAccepted?.(delivery);
            return;
          }
          this.remove(delivery.id);
          return;
        }
        const commit = () => {
          if (!this.remove(delivery.id)) return;
          this.user.delivered(delivery, frame.outcome);
        };
        const confirmation = this.user.confirm?.(delivery, frame.outcome);
        if (confirmation) this.after(socket, confirmation.then(commit));
        else commit();
        return;
      }
      case "report": {
        const stored = this.report(frame.threadId);
        if (stored !== null && stored.sequence > frame.sequence) return;
        this.sql.exec(
          "INSERT OR REPLACE INTO reports VALUES (?, ?, ?)",
          frame.threadId,
          frame.sequence,
          encodeState(frame.state),
        );
        this.user.reported(frame);
        return;
      }
      case "released":
        this.user.released(frame.threadId, frame.holdIds);
        return;
    }
  }

  // Leave the row intact on RPC failure. The machine replays the same delivery on reconnect.
  private after(socket: WebSocket, work: Promise<void>) {
    this.ctx.waitUntil(work.catch(() => socket.close(1011, "Delivery unavailable")));
  }

  /** The oldest unconfirmed message of a thread; the next follows once the machine confirms it. */
  private sendNext(threadId: string) {
    const [row] = this.sql
      .exec<{ body: string }>(
        "SELECT body FROM deliveries WHERE thread_id = ? ORDER BY position LIMIT 1",
        threadId,
      )
      .toArray();
    const socket = this.ready;
    if (!row || !socket) return;
    const delivery = decodeDelivery(row.body);
    if ("type" in delivery) {
      if (delivery.type === "start-coordinator" && (this.protocol ?? 0) < 3) return;
      if (delivery.type === "settle-thread" && (this.protocol ?? 0) < 5) return;
      this.send(delivery);
      return;
    }
    if (delivery.id.startsWith(WORKSTREAM_PR_PREFIX) && (this.protocol ?? 0) < 3) {
      const outcome: DeliveryOutcome = {
        type: "refused",
        reason: "Machine protocol predates workstream PR delivery.",
      };
      const commit = () => {
        if (!this.remove(delivery.id)) return;
        this.user.delivered(delivery, outcome);
      };
      const confirmation = this.user.confirm?.(delivery, outcome);
      if (confirmation) this.after(socket, confirmation.then(commit));
      else commit();
      return;
    }
    if (delivery.policy) {
      if ((this.protocol ?? 0) >= 2)
        this.send({
          type: "offer",
          deliveryId: delivery.id,
          threadId: delivery.threadId,
          event: delivery.policy.event,
        });
      return;
    }
    this.dispatch(socket, delivery);
  }

  private dispatch(socket: WebSocket, delivery: Delivery, defer = false) {
    const authorization = this.user.authorize?.(delivery, defer);
    if (delivery.policy && !authorization) return;
    if (!authorization) this.send({ type: "deliver", delivery });
    else
      this.after(
        socket,
        authorization.then((allowed) => {
          if (!allowed || defer) this.recall(delivery.id);
          else if (
            socket === this.ready &&
            this.sql.exec("SELECT 1 FROM deliveries WHERE id=?", delivery.id).toArray().length
          )
            this.send({
              type: "deliver",
              delivery:
                typeof allowed === "number" ? { ...delivery, dispatchUntil: allowed } : delivery,
            });
        }),
      );
  }

  deliver(delivery: Delivery | RetireCoordinator | StartCoordinator | SettleThread): void {
    // Older desktops ignore new frame types. Keep those out of the normal message queue.
    const lane =
      "type" in delivery || delivery.policy ? "conditional:" + delivery.id : delivery.threadId;
    const waiting = this.sql
      .exec("SELECT 1 FROM deliveries WHERE thread_id = ? LIMIT 1", lane)
      .toArray().length;
    this.sql.exec(
      "INSERT OR IGNORE INTO deliveries (id, thread_id, body) VALUES (?, ?, ?)",
      delivery.id,
      lane,
      encodeDelivery(delivery),
    );
    if (waiting === 0) this.sendNext(lane);
  }

  recallMatching(threadId: string, prefix: string): void {
    const removed = this.sql
      .exec(
        "DELETE FROM deliveries WHERE thread_id = ? AND substr(id,1,length(?)) = ? RETURNING id",
        threadId,
        prefix,
        prefix,
      )
      .toArray();
    if (removed.length > 0) this.sendNext(threadId);
  }

  recallByHoldId(threadId: string, holdId: string): void {
    const rows = this.sql
      .exec<{ id: string; body: string }>(
        "SELECT id, body FROM deliveries WHERE thread_id = ?",
        threadId,
      )
      .toArray();
    let removed = false;
    for (const row of rows) {
      const delivery = decodeDelivery(row.body);
      if (!("type" in delivery) && delivery.holdId === holdId) {
        this.sql.exec("DELETE FROM deliveries WHERE id = ?", row.id);
        removed = true;
      }
    }
    if (removed) this.sendNext(threadId);
  }

  /** Takes back a message the machine has not confirmed. It may still arrive. */
  recall(deliveryId: string): void {
    this.remove(deliveryId);
  }
  private remove(deliveryId: string) {
    const [row] = this.sql
      .exec<{ thread_id: string }>(
        "DELETE FROM deliveries WHERE id = ? RETURNING thread_id",
        deliveryId,
      )
      .toArray();
    if (row !== undefined) this.sendNext(row.thread_id);
    return row !== undefined;
  }

  report(threadId: string): { readonly sequence: number; readonly state: ThreadState } | null {
    const [row] = this.sql
      .exec<{ sequence: number; state: string }>(
        "SELECT sequence, state FROM reports WHERE thread_id = ?",
        threadId,
      )
      .toArray();
    return row === undefined ? null : { sequence: row.sequence, state: decodeState(row.state) };
  }

  /** Call after the followed threads changed. Reports of the others are dropped. */
  followedChanged(): void {
    const followed = this.user.followedThreads();
    const kept = new Set(followed);
    for (const { thread_id } of this.sql
      .exec<{ thread_id: string }>("SELECT thread_id FROM reports")
      .toArray()) {
      if (!kept.has(thread_id)) {
        this.sql.exec("DELETE FROM reports WHERE thread_id = ?", thread_id);
      }
    }
    this.send({
      type: "follow",
      threadIds: followed.map((id) => ThreadId.make(id)),
      describe: this.user.describedThreads(),
    });
  }

  /** Call after cloud-synced holds (such as active workstream watches) changed. */
  holdsChanged(): void {
    if ((this.protocol ?? 0) < 4 || !this.user.syncHolds) return;
    this.send({
      type: "sync-holds",
      holds: this.user.syncHolds().map(({ threadId, holds }) => ({
        threadId: ThreadId.make(threadId),
        holds: [...holds],
      })),
      ...(this.user.syncHoldsSeq ? { seq: this.user.syncHoldsSeq() } : {}),
      now: new Date(Date.now()).toISOString(),
    });
  }

  forget(): void {
    this.sql.exec("DELETE FROM deliveries");
    this.sql.exec("DELETE FROM reports");
    this.sql.exec("DELETE FROM machine_protocol");
  }
}
