/**
 * What a linked machine and the Dockyard 7 cloud say to each other about threads. The abilities are
 * general on purpose: a cloud feature is built from them, so most need no release of the machine.
 *
 * Machines update when their owner does, so the cloud meets older ones for a long time. Add
 * optional fields and new frame types only; each side ignores frames it does not know.
 */
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { MessageAuthorAttribution } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import {
  PullRequestChecksState,
  PullRequestReviewDecision,
  PullRequestState,
} from "./pullRequest.ts";
import { ThreadHold, ThreadHoldId } from "./threadHold.ts";
import { CloudPeerAccess } from "./settings.ts";

export const DOCKYARD_THREADS_PATH = "/_d7/threads";
export const DOCKYARD_CALL_PATH = "/_d7/call";
export const DOCKYARD_PEERS_PATH = "/_d7/peers";

/** Another environment signed into the same Dockyard 7 account, reported by D7 Cloud. */
export const DockyardPeerInfo = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  online: Schema.Boolean,
  access: CloudPeerAccess,
  linkedAt: IsoDateTime,
  lastSeenAt: Schema.NullOr(IsoDateTime),
});
export type DockyardPeerInfo = typeof DockyardPeerInfo.Type;

export const DockyardPeersResponse = Schema.Struct({
  peers: Schema.Array(DockyardPeerInfo),
});
export type DockyardPeersResponse = typeof DockyardPeersResponse.Type;
/** Their own words, because the cloud answers them for every socket of a machine, browsers' too. */
export const DOCKYARD_THREADS_PING = "d7-threads-ping";
export const DOCKYARD_THREADS_PONG = "d7-threads-pong";
export const DOCKYARD_PROTOCOL_VERSION = 5;

export const DOCKYARD_THREAD_TOOLS_PATH = "/api/dockyard/thread-tools";
export const DOCKYARD_WATCH_HOLD_HEADER = "X-D7-Watch-Hold";
export const WorkstreamWatchHoldSync = Schema.Struct({
  holds: Schema.Array(ThreadHold),
  seq: NonNegativeInt,
});
export type WorkstreamWatchHoldSync = typeof WorkstreamWatchHoldSync.Type;
export const WorkstreamWatchHoldSyncJson = Schema.fromJsonString(WorkstreamWatchHoldSync);
export const DockyardThreadTool = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^d7_[a-z][a-z0-9_]{0,60}$/)),
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  annotations: Schema.optional(
    Schema.Struct({
      idempotentHint: Schema.Boolean,
      destructiveHint: Schema.Boolean,
    }),
  ),
  inputSchema: Schema.StructWithRest(
    Schema.Struct({
      type: Schema.Literal("object"),
      properties: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
      required: Schema.optional(Schema.Array(Schema.String)),
    }),
    [Schema.Record(Schema.String, Schema.Unknown)],
  ),
});
export type DockyardThreadTool = typeof DockyardThreadTool.Type;

/** The one tool agents have for everything the cloud keeps: it runs their code in a transaction. */
export const TRANSACT_TOOL_NAME = "d7_transact";
/** Asks the catalog for that tool alone, without the ones it replaced. */
export const THREAD_TOOLS_VERSION = "2";

/** What only the calling machine knows about a tool call. Every part may be missing. */
export const ThreadToolContext = Schema.Struct({
  model: Schema.optional(Schema.String),
  localProjectId: Schema.optional(Schema.String),
  /** Where new tasks were found. */
  provenance: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  /** The checkout a review is requested for. */
  checkout: Schema.optional(
    Schema.Struct({
      repo: Schema.optional(Schema.String),
      branch: Schema.optional(Schema.String),
      base: Schema.optional(Schema.String),
      head: Schema.optional(Schema.String),
    }),
  ),
  /** Length-limited summary of how the user guided the thread, attached when requesting a review. */
  userGuidance: Schema.optional(
    Schema.Struct({
      summary: Schema.String,
      truncated: Schema.Boolean,
    }),
  ),
  /** The machine's own threads among those the call names. */
  threads: Schema.optional(
    Schema.Array(
      Schema.Struct({
        threadId: TrimmedNonEmptyString,
        environmentId: Schema.optional(Schema.NullOr(Schema.String)),
        title: Schema.optional(Schema.String),
        branch: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  /**
   * What the caller is held to, with the reason it is told. A delegate does shared work, but what
   * runs its parent's thread or speaks for the user is not its to change.
   */
  limit: Schema.optional(
    Schema.Struct({
      to: Schema.Literals(["reads", "delegated"]),
      reason: Schema.String,
    }),
  ),
});
export type ThreadToolContext = typeof ThreadToolContext.Type;

/** What a tool reply tells the calling machine as its `machine`, never shown to the agent. */
export const ThreadToolMachineReply = Schema.Struct({
  /** Workstreams made without saying whether the calling thread belongs in them. */
  createdWorkstreamIds: Schema.optional(Schema.Array(Schema.String)),
  /** The workstream the calling thread now coordinates. */
  coordinating: Schema.optional(
    Schema.Struct({
      workstreamId: Schema.String,
      title: Schema.String,
      description: Schema.String,
      avatarSeed: Schema.String,
    }),
  ),
});
export type ThreadToolMachineReply = typeof ThreadToolMachineReply.Type;

export const WORKSTREAM_WATCH_PREFIX = "workstream-watch:";
export const WORKSTREAM_PR_PREFIX = "workstream-pr:";
export const DeliveryId = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
export type DeliveryId = typeof DeliveryId.Type;

/** A thread anywhere among the machines of one owner. */
export const ThreadAddress = Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId });
export type ThreadAddress = typeof ThreadAddress.Type;

/** The modes an agent runs in, which bound the threads its messages may reach. */
const AgentLimits = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});

/** Conditional deliveries are offered without content before the cloud authorizes dispatch. */
export const DeliveryPolicy = Schema.Union([
  Schema.Struct({ event: Schema.Literals(["question", "intervention", "agent_message"]) }),
  Schema.Struct({ event: Schema.Literals(["memory", "agent"]), runId: TrimmedNonEmptyString }),
  Schema.Struct({
    event: Schema.Literal("ci_failure"),
    expiresAt: PositiveInt,
    pullRequest: Schema.Struct({ url: TrimmedNonEmptyString, headSha: TrimmedNonEmptyString }),
  }),
  Schema.Struct({
    event: Schema.Literal("launch"),
    title: TrimmedNonEmptyString,
    base: TrimmedNonEmptyString,
  }),
]);
export type DeliveryPolicy = typeof DeliveryPolicy.Type;

export const launchThreadId = (deliveryId: string) =>
  ThreadId.make("d7:launch:" + deliveryId.slice(deliveryId.lastIndexOf(":") + 1));

/** A message for a thread. The cloud repeats it until the machine confirms it, under the same id. */
export const Delivery = Schema.Struct({
  id: DeliveryId,
  policy: Schema.optional(DeliveryPolicy),
  dispatchUntil: Schema.optional(PositiveInt),
  threadId: ThreadId,
  text: Schema.String,
  /** "auto" may join the turn that runs; "queue" always starts a turn after it. */
  mode: Schema.Literals(["auto", "queue"]),
  /** How clients show the message instead of its text, for one that Dockyard 7 wrote. */
  notice: Schema.optional(
    Schema.Struct({
      summary: TrimmedNonEmptyString,
      outcome: Schema.Literals(["updated", "failed"]),
      detail: Schema.optional(Schema.String),
    }),
  ),
  /** The person who wrote it. Without one the message is an agent's, or Dockyard 7's own. */
  author: Schema.optional(MessageAuthorAttribution),
  /** The thread whose agent wrote it. */
  sender: Schema.optional(
    Schema.Struct({
      ...ThreadAddress.fields,
      title: Schema.String,
      /** Set when the message may not reach a thread that runs in broader modes. */
      limits: Schema.optional(AgentLimits),
    }),
  ),
  /** The hold this message ends, in the same step. Without that hold nobody waits for it. */
  releases: Schema.optional(ThreadHoldId),
  /** Workstream watch hold generation that produced this wake, if any. */
  holdId: Schema.optional(ThreadHoldId),
});
export type Delivery = typeof Delivery.Type;

export const DeliveryOutcome = Schema.Union([
  /** `sequence` orders the delivery against the thread's reports. */
  Schema.Struct({ type: Schema.Literal("accepted"), sequence: NonNegativeInt }),
  Schema.Struct({ type: Schema.Literal("refused"), reason: TrimmedNonEmptyString }),
  Schema.Struct({ type: Schema.Literal("moved"), to: ThreadAddress }),
]);
export type DeliveryOutcome = typeof DeliveryOutcome.Type;

/** The end of a turn. */
export const FinishedTurn = Schema.Struct({
  id: TrimmedNonEmptyString,
  outcome: Schema.Literals(["completed", "failed", "stopped", "removed"]),
  endedAt: IsoDateTime,
  error: Schema.optional(Schema.String),
  /** The delivery that started it, if one did. */
  deliveryId: Schema.optional(DeliveryId),
  /** True when the turn was triggered by a watch wake (workstream or thread watch). */
  fromWatch: Schema.optional(Schema.Boolean),
  /** Thread whose agent interrupted this turn, when a person did not. */
  stoppedByThreadId: Schema.optional(ThreadId),
  /** The last message its agent wrote. */
  text: Schema.optional(Schema.String),
});
export type FinishedTurn = typeof FinishedTurn.Type;

export const ThreadState = Schema.Union([
  Schema.Struct({ type: Schema.Literal("working") }),
  Schema.Struct({ type: Schema.Literal("waiting-for-user") }),
  Schema.Struct({
    type: Schema.Literal("idle"),
    lastTurn: Schema.NullOr(FinishedTurn),
    /** The agent left something running, or waits for something, that wakes it again. */
    backgroundWork: Schema.optional(Schema.Boolean),
    /** Turns wait behind a pause that only the user ends. */
    queuePaused: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("gone"),
    reason: Schema.Literals(["deleted", "archived", "settled", "moved"]),
    movedTo: Schema.optional(ThreadAddress),
  }),
]);
export type ThreadState = typeof ThreadState.Type;

/** Where a thread stands after a turn, one short sentence each, or null where nothing applies. */
export const ThreadRecap = Schema.Struct({
  /** The finished turn it was written after. */
  turnId: TrimmedNonEmptyString,
  done: Schema.NullOr(Schema.String),
  next: Schema.NullOr(Schema.String),
  blocked: Schema.NullOr(Schema.String),
  needsUser: Schema.NullOr(Schema.String),
});
export type ThreadRecap = typeof ThreadRecap.Type;

/** A pull request of a thread, as its machine last read it. */
export const ReportedPullRequest = Schema.Struct({
  url: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  title: Schema.NullOr(Schema.String),
  /** Null until the machine first reads the pull request. */
  state: Schema.NullOr(PullRequestState),
  isDraft: Schema.Boolean,
  checks: Schema.NullOr(PullRequestChecksState),
  review: Schema.NullOr(PullRequestReviewDecision),
});
export type ReportedPullRequest = typeof ReportedPullRequest.Type;

/** What the cloud shows of a thread to people who may open it. */
export const ThreadAbout = Schema.Struct({
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  pullRequests: Schema.Array(ReportedPullRequest),
  /** Absent while none is written for the last turn; the cloud then keeps the one it has. */
  recap: Schema.optional(ThreadRecap),
});
export type ThreadAbout = typeof ThreadAbout.Type;

/** A followed thread to describe as well, with the recap the cloud has of it. */
export const DescribedThread = Schema.Struct({
  threadId: ThreadId,
  recap: Schema.NullOr(ThreadRecap),
});
export type DescribedThread = typeof DescribedThread.Type;

export const MachineFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("availability"),
    deliveryId: DeliveryId,
    ready: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("hello"),
    protocol: Schema.Int,
  }),
  Schema.Struct({
    type: Schema.Literal("delivered"),
    deliveryId: DeliveryId,
    outcome: DeliveryOutcome,
  }),
  Schema.Struct({
    type: Schema.Literal("report"),
    threadId: ThreadId,
    /** Grows with every change on the machine, so an older report never replaces a newer one. */
    sequence: NonNegativeInt,
    state: ThreadState,
    /** Set for the threads the cloud asked to have described, until they are deleted. */
    about: Schema.optional(ThreadAbout),
    /** Thread that initiated the latest lifecycle change (`settle`/`unsettle`/`archive`/`unarchive`). */
    lifecycleActorThreadId: Schema.optional(ThreadId),
  }),
  /** Holds the thread does not have, because its user stopped the wait or it was never told. */
  Schema.Struct({
    type: Schema.Literal("released"),
    threadId: ThreadId,
    holdIds: Schema.Array(ThreadHoldId),
  }),
]);
export type MachineFrame = typeof MachineFrame.Type;

/** Delivered until acknowledged, separately from messages so older machines never start a turn. */
export const RetireCoordinator = Schema.Struct({
  type: Schema.Literal("retire-coordinator"),
  id: DeliveryId,
  threadId: ThreadId,
  workstreamId: TrimmedNonEmptyString,
  /** Interrupt any active turn immediately instead of waiting for it to finish. */
  interrupt: Schema.optional(Schema.Boolean),
});
export type RetireCoordinator = typeof RetireCoordinator.Type;

/** Delivered until acknowledged to auto-start a coordinator thread on a v3+ machine. */
export const StartCoordinator = Schema.Struct({
  type: Schema.Literal("start-coordinator"),
  id: DeliveryId,
  threadId: ThreadId,
  workstreamId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  goal: Schema.String,
  projectRepos: Schema.Array(Schema.String),
  avatarSeed: TrimmedNonEmptyString,
  prompt: Schema.String,
  modelSelection: Schema.optional(ModelSelection),
});
export type StartCoordinator = typeof StartCoordinator.Type;

/** Delivered until acknowledged to settle a linked thread on a v5+ machine when closing a workstream. */
export const SettleThread = Schema.Struct({
  type: Schema.Literal("settle-thread"),
  id: DeliveryId,
  threadId: ThreadId,
  workstreamId: TrimmedNonEmptyString,
  /** When workstream close was requested; machines skip settling if newer work started after this timestamp. */
  requestedAt: Schema.optional(IsoDateTime),
});
export type SettleThread = typeof SettleThread.Type;

export const CloudFrame = Schema.Union([
  RetireCoordinator,
  StartCoordinator,
  SettleThread,
  /** Everything the machine should do for the cloud now, so nothing missed while apart matters. */
  Schema.Struct({
    type: Schema.Literal("welcome"),
    protocol: Schema.Int,
    follow: Schema.Array(ThreadId),
    describe: Schema.optional(Schema.Array(DescribedThread)),
    /** Every hold the cloud still means to end. The machine ends its others itself. */
    holds: Schema.Array(Schema.Struct({ threadId: ThreadId, holdIds: Schema.Array(ThreadHoldId) })),
    /** Cloud-synced holds (such as active workstream watches) that the machine should keep open. */
    syncHolds: Schema.optional(
      Schema.Array(Schema.Struct({ threadId: ThreadId, holds: Schema.Array(ThreadHold) })),
    ),
    /** Monotonic sequence for cloud-synced holds, used to ignore stale out-of-order snapshots. */
    syncHoldsSeq: Schema.optional(NonNegativeInt),
    /** The cloud's clock, for a hold opened while this was on its way. */
    now: IsoDateTime,
  }),
  /** Replaces the set of cloud-synced holds (such as workstream watches) on this machine. */
  Schema.Struct({
    type: Schema.Literal("sync-holds"),
    holds: Schema.Array(Schema.Struct({ threadId: ThreadId, holds: Schema.Array(ThreadHold) })),
    seq: Schema.optional(NonNegativeInt),
    now: IsoDateTime,
  }),
  /** The threads to report on, replacing the list before. */
  Schema.Struct({
    type: Schema.Literal("follow"),
    threadIds: Schema.Array(ThreadId),
    describe: Schema.optional(Schema.Array(DescribedThread)),
  }),
  Schema.Struct({
    type: Schema.Literal("offer"),
    deliveryId: DeliveryId,
    threadId: ThreadId,
    event: Schema.Literals([
      "question",
      "intervention",
      "agent_message",
      "memory",
      "agent",
      "ci_failure",
      "launch",
    ]),
  }),
  Schema.Struct({ type: Schema.Literal("deliver"), delivery: Delivery }),
]);
export type CloudFrame = typeof CloudFrame.Type;

export const MachineFrameJson = Schema.fromJsonString(MachineFrame);
export const CloudFrameJson = Schema.fromJsonString(CloudFrame);

export const QUESTION_MAX_CHARS = 8_000;
export const QUESTION_DEFAULT_WAIT_HOURS = 24;
export const QUESTION_MAX_WAIT_HOURS = 7 * 24;

/** What a thread's agent asks of the cloud. The machine has already checked what it may do. */
export const CloudCall = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ask"),
    from: Schema.Struct({ threadId: ThreadId, title: Schema.String, limits: AgentLimits }),
    /** Without an environment, Dockyard 7 looks for the thread among the owner's machines. */
    to: Schema.Struct({
      environmentId: Schema.optional(EnvironmentId),
      threadId: ThreadId,
      title: Schema.optional(Schema.String),
    }),
    question: TrimmedNonEmptyString.check(Schema.isMaxLength(QUESTION_MAX_CHARS)),
    waitHours: Schema.Number.check(
      Schema.isGreaterThan(0),
      Schema.isLessThanOrEqualTo(QUESTION_MAX_WAIT_HOURS),
    ),
  }),
  /** Answers a question this thread was asked, or takes back one it asked. */
  Schema.Struct({
    type: Schema.Literal("answer"),
    threadId: ThreadId,
    questionId: ThreadHoldId,
    answer: TrimmedNonEmptyString,
    dismissed: Schema.Boolean,
  }),
]);
export type CloudCall = typeof CloudCall.Type;

export const CloudCallResult = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("asked"),
    to: Schema.Struct({ ...ThreadAddress.fields, title: Schema.optional(Schema.String) }),
    /** Named by the question. Opened before the agent hears back and can end its turn. */
    hold: ThreadHold,
  }),
  Schema.Struct({
    type: Schema.Literal("answered"),
    outcome: Schema.Literals(["answered", "dismissed", "withdrawn"]),
    asker: Schema.Struct({ ...ThreadAddress.fields, title: Schema.String }),
  }),
  Schema.Struct({ type: Schema.Literal("refused"), message: TrimmedNonEmptyString }),
]);
export type CloudCallResult = typeof CloudCallResult.Type;
