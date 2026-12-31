import { EnvironmentId, type IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CloudCall,
  CloudCallResult,
  Delivery,
  DeliveryOutcome,
} from "@t3tools/contracts/dockyardProtocol";
import {
  THREAD_HOLD_MAX_PER_THREAD,
  THREAD_QUESTION_HOLD_SUMMARY_PREFIX,
  sanitizeThreadHoldThread,
} from "@t3tools/contracts/threadHold";

import type { SqlMigration } from "../db/migrate.ts";
import { randomToken } from "../lib/crypto.ts";
import type { MachineLink } from "./MachineLink.ts";
import {
  nextStep,
  type OpenQuestion,
  questionDeliveryId,
  reminderDeliveryId,
} from "./questionRules.ts";
import {
  type AskedQuestion,
  formatOutcome,
  formatQuestion,
  formatReminder,
  formatUnreachable,
  type QuestionOutcome,
  type ReceivedQuestion,
} from "./questionText.ts";

const RETRY_MS = 30_000;
/** The asked machine's record settles first; this one only steps in when that failed. */
const ASKER_DEADLINE_GRACE_MS = 2 * 60_000;

export const questionsMigration: SqlMigration = {
  id: "005_questions",
  statements: [
    // Questions that threads of this machine were asked. This record decides what happens to them.
    `CREATE TABLE IF NOT EXISTS received_questions (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      asker_machine TEXT NOT NULL,
      asker_environment TEXT NOT NULL,
      asker_thread TEXT NOT NULL,
      asker_title TEXT NOT NULL,
      asker_limits TEXT NOT NULL,
      text TEXT NOT NULL,
      asked_at INTEGER NOT NULL,
      deadline INTEGER NOT NULL,
      wake_at INTEGER NOT NULL,
      accepted_sequence INTEGER,
      reminders INTEGER NOT NULL DEFAULT 0,
      reminded_turn TEXT,
      reminded_sequence INTEGER
    )`,
    // Questions that threads of this machine asked, kept until their outcome has arrived there.
    `CREATE TABLE IF NOT EXISTS asked_questions (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      to_machine TEXT NOT NULL,
      to_thread TEXT NOT NULL,
      to_title TEXT,
      text TEXT NOT NULL,
      asked_at INTEGER NOT NULL,
      deadline INTEGER NOT NULL,
      settled INTEGER NOT NULL DEFAULT 0
    )`,
    // News for the record of another machine, repeated until it has taken it.
    `CREATE TABLE IF NOT EXISTS question_news (
      question_id TEXT PRIMARY KEY,
      machine TEXT NOT NULL,
      body TEXT NOT NULL,
      retry_at INTEGER NOT NULL
    )`,
  ],
};

type ReceivedRow = {
  id: string;
  thread_id: string;
  asker_machine: string;
  asker_environment: string;
  asker_thread: string;
  asker_title: string;
  asker_limits: string;
  text: string;
  asked_at: number;
  deadline: number;
  wake_at: number;
  accepted_sequence: number | null;
  reminders: number;
  reminded_turn: string | null;
  reminded_sequence: number | null;
};

type AskedRow = {
  id: string;
  thread_id: string;
  to_machine: string;
  to_thread: string;
  to_title: string | null;
  text: string;
  asked_at: number;
  deadline: number;
  settled: number;
};

type AskCall = Extract<CloudCall, { type: "ask" }>;

/** A question on its way to the machine of the thread it is for. */
export interface QuestionHandover {
  readonly id: string;
  readonly threadId: string;
  readonly askerMachine: string;
  readonly askerEnvironment: string;
  readonly askerThread: string;
  readonly askerTitle: string;
  readonly askerLimits: AskCall["from"]["limits"];
  readonly text: string;
  readonly askedAt: number;
  readonly deadline: number;
}

export type QuestionNews =
  | {
      readonly type: "outcome";
      readonly outcome: QuestionOutcome;
      /** The environment of the thread that replied. */
      readonly repliedIn?: string;
    }
  | { readonly type: "withdrawn" }
  | { readonly type: "moved"; readonly machine: string; readonly threadId: string }
  /** For a machine that only took over the asking thread. */
  | { readonly type: "late-outcome"; readonly delivery: Delivery };

/** The same record of another machine of this owner. */
export interface QuestionPeer {
  /** Null when it is not this owner's. */
  receiveQuestion(
    owner: string,
    question: QuestionHandover,
  ): Promise<
    | { readonly type: "taken"; readonly title: string | null }
    | { readonly type: "outdated"; readonly label: string }
    | null
  >;
  receiveQuestionNews(owner: string, questionId: string, news: QuestionNews): Promise<void>;
}

export interface QuestionsHost {
  readonly owner: () => string | null;
  readonly environmentId: () => string | null;
  readonly peer: (machineId: string) => QuestionPeer;
  /** The owner's machine that is the environment, or that has the thread. */
  readonly findMachine: (target: {
    readonly environmentId?: string | undefined;
    readonly threadId: string;
  }) => Promise<{ readonly machineId: string; readonly environmentId: string } | null>;
  /** Call after anything changed when to look again. */
  readonly wakeChanged: () => void;
}

const outcomeDeliveryId = (questionId: string) => `question-outcome:${questionId}`;

const iso = (ms: number): IsoDateTime => new Date(ms).toISOString();

const openQuestion = (row: ReceivedRow): OpenQuestion => ({
  askedAt: row.asked_at,
  deadline: row.deadline,
  acceptedSequence: row.accepted_sequence,
  reminders: row.reminders,
  remindedTurn: row.reminded_turn,
  remindedSequence: row.reminded_sequence,
});

const receivedText = (row: ReceivedRow): ReceivedQuestion => ({
  id: row.id,
  text: row.text,
  askerTitle: row.asker_title,
});

const askedText = (row: AskedRow): AskedQuestion => ({
  id: row.id,
  text: row.text,
  toThread: row.to_thread,
  toTitle: row.to_title,
});

const refused = (message: string): CloudCallResult => ({ type: "refused", message });

/**
 * Questions between the threads of one owner's machines. The asked thread's machine record decides
 * when to remind and when to give up. The asker's keeps its hold and brings it the outcome.
 */
export class Questions {
  private readonly sql: SqlStorage;
  private readonly transaction: <A>(run: () => A) => A;
  private readonly host: QuestionsHost;
  /** Set by the owner of both, which the link in turn asks for the threads to follow. */
  link!: MachineLink;
  constructor(ctx: DurableObjectState, host: QuestionsHost) {
    this.sql = ctx.storage.sql;
    this.transaction = (run) => ctx.storage.transactionSync(run);
    this.host = host;
  }

  followedThreads(): ReadonlyArray<string> {
    return this.sql
      .exec<{ thread_id: string }>("SELECT DISTINCT thread_id FROM received_questions")
      .toArray()
      .map(({ thread_id }) => thread_id);
  }

  private asked(questionId: string): AskedRow | undefined {
    return this.sql
      .exec<AskedRow>("SELECT * FROM asked_questions WHERE id = ? AND settled = 0", questionId)
      .toArray()[0];
  }

  holds(): ReadonlyArray<{ threadId: string; holdIds: ReadonlyArray<string> }> {
    const byThread = new Map<string, Array<string>>();
    for (const { id, thread_id } of this.sql
      .exec<{ id: string; thread_id: string }>("SELECT id, thread_id FROM asked_questions")
      .toArray()) {
      const holdIds = byThread.get(thread_id);
      if (holdIds === undefined) byThread.set(thread_id, [id]);
      else holdIds.push(id);
    }
    return [...byThread].map(([threadId, holdIds]) => ({ threadId, holdIds }));
  }

  /** `machineId` is this machine's own, which only its caller knows. */
  async call(machineId: string, call: CloudCall): Promise<CloudCallResult> {
    return call.type === "ask" ? this.ask(machineId, call) : this.answer(call);
  }

  private async ask(machineId: string, call: AskCall): Promise<CloudCallResult> {
    const owner = this.host.owner();
    const environmentId = this.host.environmentId();
    if (owner === null || environmentId === null) return refused("This machine is not linked.");
    const waitsFor = this.sql
      .exec("SELECT 1 FROM asked_questions WHERE thread_id = ?", call.from.threadId)
      .toArray().length;
    if (waitsFor >= THREAD_HOLD_MAX_PER_THREAD) {
      return refused(
        `A thread can wait on at most ${THREAD_HOLD_MAX_PER_THREAD} questions at once.`,
      );
    }
    const target =
      call.to.environmentId === environmentId
        ? { machineId, environmentId }
        : await this.host.findMachine(call.to);
    if (target === null) {
      const missing =
        call.to.environmentId === undefined
          ? `thread ${call.to.threadId}`
          : `environment ${call.to.environmentId}`;
      return refused(
        `Dockyard 7 knows no ${missing}. Only threads on machines linked to the same Dockyard 7 account can ask each other.`,
      );
    }
    if (target.machineId === machineId && call.to.threadId === call.from.threadId) {
      return refused("A thread cannot ask itself.");
    }
    const now = Date.now();
    const id = `tq_${randomToken(12)}`;
    const deadline = now + call.waitHours * 3_600_000;
    const given = call.to.title?.trim() || null;
    this.sql.exec(
      "INSERT INTO asked_questions VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)",
      id,
      call.from.threadId,
      target.machineId,
      call.to.threadId,
      given,
      call.question,
      now,
      deadline,
    );
    this.host.wakeChanged();
    const taken = await this.host
      .peer(target.machineId)
      .receiveQuestion(owner, {
        id,
        threadId: call.to.threadId,
        askerMachine: machineId,
        askerEnvironment: environmentId,
        askerThread: call.from.threadId,
        askerTitle: call.from.title,
        askerLimits: call.from.limits,
        text: call.question,
        askedAt: now,
        deadline,
      })
      .catch(() => null);
    if (taken === null) {
      // It may have been taken although the reply was lost.
      this.sql.exec("DELETE FROM asked_questions WHERE id = ?", id);
      this.tell(target.machineId, id, { type: "withdrawn" });
      this.host.wakeChanged();
      return refused("Dockyard 7 could not hand the question over. Try again in a minute.");
    }
    if (taken.type === "outdated") {
      this.sql.exec("DELETE FROM asked_questions WHERE id = ?", id);
      this.host.wakeChanged();
      return refused(
        `The machine "${taken.label}" runs a D7 from before questions between machines. Ask the user to update it.`,
      );
    }
    const title = given ?? taken.title;
    this.sql.exec("UPDATE asked_questions SET to_title = ? WHERE id = ?", title, id);
    const name = title ?? call.to.threadId;
    const targetThread = sanitizeThreadHoldThread({
      threadId: call.to.threadId,
      environmentId: target.environmentId,
      title,
    });
    return {
      type: "asked",
      to: {
        environmentId: EnvironmentId.make(target.environmentId),
        threadId: call.to.threadId,
        ...(title === null ? {} : { title }),
      },
      hold: {
        id,
        summary: `${THREAD_QUESTION_HOLD_SUMMARY_PREFIX}${name.length > 200 ? `${name.slice(0, 200)}…` : name}`,
        openedAt: iso(now),
        ...(targetThread !== null ? { threads: [targetThread] } : {}),
        expiresAt: iso(deadline),
        expiredMessage: formatUnreachable({
          id,
          text: call.question,
          toThread: call.to.threadId,
          toTitle: title,
        }),
      },
    };
  }

  private answer(call: Extract<CloudCall, { type: "answer" }>): CloudCallResult {
    const environmentId = this.host.environmentId();
    if (environmentId === null) return refused("This machine is not linked.");
    const { questionId } = call;
    if (this.asked(questionId)?.thread_id === call.threadId) {
      if (!call.dismissed) {
        return refused(
          `This thread asked question ${questionId}, so it cannot answer it. Pass \`dismissed: true\` to stop waiting for the answer.`,
        );
      }
      this.released(call.threadId, [questionId]);
      return {
        type: "answered",
        outcome: "withdrawn",
        asker: {
          environmentId: EnvironmentId.make(environmentId),
          threadId: call.threadId,
          title: "",
        },
      };
    }
    const row = this.received(questionId);
    if (row === undefined) {
      return refused(
        `Question ${questionId} is not open. It was answered or dismissed already, or the asking thread no longer waits for it.`,
      );
    }
    if (row.thread_id !== call.threadId) {
      return refused(`Question ${questionId} was asked to another thread, not to this one.`);
    }
    const outcome = call.dismissed ? "dismissed" : "answered";
    this.settle(row, { type: outcome, text: call.answer });
    return {
      type: "answered",
      outcome,
      asker: {
        environmentId: EnvironmentId.make(row.asker_environment),
        threadId: ThreadId.make(row.asker_thread),
        title: row.asker_title,
      },
    };
  }

  /** The asking thread no longer waits. An outcome already on its way changes nothing by arriving. */
  released(threadId: string, questionIds: ReadonlyArray<string>): void {
    for (const questionId of questionIds) {
      const asked = this.asked(questionId);
      if (asked?.thread_id !== threadId) continue;
      this.sql.exec("DELETE FROM asked_questions WHERE id = ?", questionId);
      this.tell(asked.to_machine, questionId, { type: "withdrawn" });
    }
    this.host.wakeChanged();
  }

  private received(questionId: string): ReceivedRow | undefined {
    return this.sql
      .exec<ReceivedRow>("SELECT * FROM received_questions WHERE id = ?", questionId)
      .toArray()[0];
  }

  /** Takes a question for a thread of this machine. */
  receive(question: QuestionHandover): void {
    this.transaction(() => {
      if (this.received(question.id) !== undefined) return;
      this.sql.exec(
        `INSERT INTO received_questions
          (id, thread_id, asker_machine, asker_environment, asker_thread, asker_title, asker_limits, text, asked_at, deadline, wake_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        question.id,
        question.threadId,
        question.askerMachine,
        question.askerEnvironment,
        question.askerThread,
        question.askerTitle,
        JSON.stringify(question.askerLimits),
        question.text,
        question.askedAt,
        question.deadline,
        question.deadline,
      );
      this.link.deliver({
        id: questionDeliveryId(question.id),
        threadId: ThreadId.make(question.threadId),
        mode: "auto",
        sender: {
          environmentId: EnvironmentId.make(question.askerEnvironment),
          threadId: ThreadId.make(question.askerThread),
          title: question.askerTitle,
          limits: question.askerLimits,
        },
        ...formatQuestion(question),
      });
    });
    this.link.followedChanged();
    this.host.wakeChanged();
  }

  /** Ends a question asked here and leaves its outcome for the asker's machine. */
  private settle(row: ReceivedRow, outcome: QuestionOutcome): void {
    const environmentId = this.host.environmentId();
    const replied = outcome.type === "answered" || outcome.type === "dismissed";
    this.transaction(() => {
      this.sql.exec("DELETE FROM received_questions WHERE id = ?", row.id);
      this.link.recall(questionDeliveryId(row.id));
      this.tell(row.asker_machine, row.id, {
        type: "outcome",
        outcome,
        ...(replied && environmentId !== null ? { repliedIn: environmentId } : {}),
      });
    });
    this.link.followedChanged();
    this.host.wakeChanged();
  }

  private tell(machine: string, questionId: string, news: QuestionNews): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO question_news VALUES (?, ?, ?, ?)",
      questionId,
      machine,
      JSON.stringify(news),
      Date.now(),
    );
  }

  /** News about a question asked from, or handed to, this machine. Repeats change nothing. */
  receiveNews(questionId: string, news: QuestionNews): void {
    if (news.type === "late-outcome") {
      this.link.deliver(news.delivery);
      return;
    }
    if (news.type === "withdrawn") {
      const row = this.received(questionId);
      if (row === undefined) return;
      this.sql.exec("DELETE FROM received_questions WHERE id = ?", questionId);
      this.link.recall(questionDeliveryId(questionId));
      this.link.followedChanged();
      this.host.wakeChanged();
      return;
    }
    const asked = this.asked(questionId);
    if (asked === undefined) return;
    if (news.type === "moved") {
      this.sql.exec(
        "UPDATE asked_questions SET to_machine = ?, to_thread = ? WHERE id = ?",
        news.machine,
        news.threadId,
        questionId,
      );
      return;
    }
    this.bringOutcome(asked, news.outcome, news.repliedIn);
  }

  private bringOutcome(asked: AskedRow, outcome: QuestionOutcome, repliedIn?: string): void {
    this.transaction(() => {
      // The hold stays until the machine confirms the message that ends it.
      this.sql.exec("UPDATE asked_questions SET settled = 1 WHERE id = ?", asked.id);
      this.link.deliver({
        id: outcomeDeliveryId(asked.id),
        threadId: ThreadId.make(asked.thread_id),
        mode: "queue",
        ...(repliedIn === undefined
          ? {}
          : {
              sender: {
                environmentId: EnvironmentId.make(repliedIn),
                threadId: ThreadId.make(asked.to_thread),
                title: asked.to_title ?? "",
              },
            }),
        ...formatOutcome(askedText(asked), outcome),
        releases: asked.id,
      });
    });
    this.host.wakeChanged();
  }

  delivered(delivery: Delivery, outcome: DeliveryOutcome): void {
    if (delivery.releases !== undefined) {
      this.sql.exec("DELETE FROM asked_questions WHERE id = ? AND settled = 1", delivery.releases);
      if (outcome.type === "moved") void this.followAsker(delivery, delivery.releases, outcome.to);
      return;
    }
    for (const row of this.receivedBy(delivery.threadId)) {
      const isQuestion = delivery.id === questionDeliveryId(row.id);
      const isReminder =
        row.reminded_turn !== null && delivery.id === reminderDeliveryId(row.reminded_turn);
      if (!isQuestion && !isReminder) continue;
      if (outcome.type === "refused") {
        this.settle(row, { type: "closed", reason: outcome.reason });
      } else if (outcome.type === "moved") {
        this.startForward(row, outcome.to);
      } else {
        this.sql.exec(
          `UPDATE received_questions SET ${isQuestion ? "accepted_sequence" : "reminded_sequence"} = ? WHERE id = ?`,
          outcome.sequence,
          row.id,
        );
      }
    }
    this.review(delivery.threadId);
  }

  /** The asking thread now lives on another machine, which holds nothing for it. */
  private async followAsker(
    { releases: _releases, ...delivery }: Delivery,
    questionId: string,
    to: { environmentId: string; threadId: string },
  ) {
    const target = await this.host.findMachine(to).catch(() => null);
    if (target === null) return;
    this.tell(target.machineId, questionId, {
      type: "late-outcome",
      delivery: { ...delivery, threadId: ThreadId.make(to.threadId) },
    });
    this.host.wakeChanged();
  }

  private receivedBy(threadId: string): ReadonlyArray<ReceivedRow> {
    return this.sql
      .exec<ReceivedRow>(
        "SELECT * FROM received_questions WHERE thread_id = ? ORDER BY asked_at",
        threadId,
      )
      .toArray();
  }

  /** Decides what each open question of a thread needs now. */
  review(threadId: string): void {
    const report = this.link.report(threadId);
    const now = Date.now();
    const remind: Array<ReceivedRow> = [];
    let turnId = "";
    for (const row of this.receivedBy(threadId)) {
      const step = nextStep({ question: openQuestion(row), report, now });
      switch (step.type) {
        case "wait":
          this.sql.exec(
            "UPDATE received_questions SET wake_at = ? WHERE id = ?",
            step.until,
            row.id,
          );
          break;
        case "settle":
          this.settle(row, step.outcome);
          break;
        case "forward":
          this.startForward(row, step.to);
          break;
        case "remind":
          turnId = step.turnId;
          remind.push(row);
          break;
      }
    }
    if (remind.length > 0) this.remind(threadId, turnId, remind);
    this.host.wakeChanged();
  }

  private remind(threadId: string, turnId: string, rows: ReadonlyArray<ReceivedRow>): void {
    this.transaction(() => {
      for (const row of rows) {
        this.sql.exec(
          `UPDATE received_questions
            SET reminders = reminders + 1, reminded_turn = ?, reminded_sequence = NULL, wake_at = deadline
            WHERE id = ?`,
          turnId,
          row.id,
        );
      }
      this.link.deliver({
        id: reminderDeliveryId(turnId),
        threadId: ThreadId.make(threadId),
        mode: "queue",
        ...formatReminder(rows.map(receivedText)),
      });
    });
  }

  private readonly forwarding = new Set<string>();

  private startForward(row: ReceivedRow, to: { environmentId: string; threadId: string }): void {
    if (this.forwarding.has(row.id)) return;
    this.forwarding.add(row.id);
    // Tried again on the next look if this object stops first.
    this.sql.exec(
      "UPDATE received_questions SET wake_at = ? WHERE id = ?",
      Date.now() + RETRY_MS,
      row.id,
    );
    void this.forward(row, to)
      .catch(() => undefined)
      .finally(() => this.forwarding.delete(row.id));
  }

  /** Follows the thread to the machine it moved to. */
  private async forward(row: ReceivedRow, to: { environmentId: string; threadId: string }) {
    const owner = this.host.owner();
    const target = await this.host.findMachine(to);
    if (owner === null || target === null) {
      this.settle(row, {
        type: "closed",
        reason: "it moved to an environment that Dockyard 7 cannot reach.",
      });
      return;
    }
    const taken = await this.host.peer(target.machineId).receiveQuestion(owner, {
      id: row.id,
      threadId: to.threadId,
      askerMachine: row.asker_machine,
      askerEnvironment: row.asker_environment,
      askerThread: row.asker_thread,
      askerTitle: row.asker_title,
      askerLimits: JSON.parse(row.asker_limits) as AskCall["from"]["limits"],
      text: row.text,
      askedAt: row.asked_at,
      deadline: row.deadline,
    });
    if (taken === null || this.received(row.id) === undefined) return;
    if (taken.type === "outdated") {
      this.settle(row, {
        type: "closed",
        reason: `it moved to the machine "${taken.label}", whose D7 is too old for questions.`,
      });
      return;
    }
    this.transaction(() => {
      this.sql.exec("DELETE FROM received_questions WHERE id = ?", row.id);
      this.tell(row.asker_machine, row.id, {
        type: "moved",
        machine: target.machineId,
        threadId: to.threadId,
      });
    });
    this.link.followedChanged();
    this.host.wakeChanged();
  }

  /** Does what is due. */
  async tick(): Promise<void> {
    const now = Date.now();
    for (const { thread_id } of this.sql
      .exec<{ thread_id: string }>(
        "SELECT DISTINCT thread_id FROM received_questions WHERE wake_at <= ?",
        now,
      )
      .toArray()) {
      this.review(thread_id);
    }
    for (const asked of this.sql
      .exec<AskedRow>(
        "SELECT * FROM asked_questions WHERE settled = 0 AND deadline <= ?",
        now - ASKER_DEADLINE_GRACE_MS,
      )
      .toArray()) {
      this.bringOutcome(asked, { type: "expired", delivered: true });
    }
    await this.sendNews(now);
    this.host.wakeChanged();
  }

  /** When to look again, or null when nothing is open. */
  nextWake(): number | null {
    const [next] = this.sql
      .exec<{ at: number | null }>(
        `SELECT MIN(at) AS at FROM (
          SELECT MIN(wake_at) AS at FROM received_questions
          UNION ALL SELECT MIN(deadline) + ${ASKER_DEADLINE_GRACE_MS} FROM asked_questions WHERE settled = 0
          UNION ALL SELECT MIN(retry_at) FROM question_news
        )`,
      )
      .toArray();
    return next?.at ?? null;
  }

  private async sendNews(now: number): Promise<void> {
    const owner = this.host.owner();
    const due = this.sql
      .exec<{ question_id: string; machine: string; body: string }>(
        "SELECT question_id, machine, body FROM question_news WHERE retry_at <= ?",
        now,
      )
      .toArray();
    await Promise.all(
      due.map(async ({ question_id, machine, body }) => {
        try {
          if (owner !== null) {
            const news = JSON.parse(body) as QuestionNews;
            await this.host.peer(machine).receiveQuestionNews(owner, question_id, news);
          }
          this.sql.exec(
            "DELETE FROM question_news WHERE question_id = ? AND body = ?",
            question_id,
            body,
          );
        } catch {
          this.sql.exec(
            "UPDATE question_news SET retry_at = ? WHERE question_id = ?",
            Date.now() + RETRY_MS,
            question_id,
          );
        }
      }),
    );
  }

  /** The machine is being unlinked: nobody here can answer or hear an answer anymore. */
  async close(): Promise<void> {
    for (const row of this.sql.exec<ReceivedRow>("SELECT * FROM received_questions").toArray()) {
      this.settle(row, { type: "closed", reason: "its machine was unlinked from Dockyard 7." });
    }
    for (const asked of this.sql
      .exec<AskedRow>("SELECT * FROM asked_questions WHERE settled = 0")
      .toArray()) {
      this.tell(asked.to_machine, asked.id, { type: "withdrawn" });
    }
    this.sql.exec("DELETE FROM asked_questions");
    await this.sendNews(Date.now());
    // Their own deadlines end whatever could not be told.
    this.sql.exec("DELETE FROM question_news");
  }
}
