import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MessageAuthorAttribution } from "@t3tools/contracts/composerContext";
import type { Delivery, DeliveryOutcome } from "@t3tools/contracts/dockyardProtocol";
import type { WaitingPrompt } from "@t3tools/contracts/waitingPrompts";

import type { SqlMigration } from "../db/migrate.ts";
import type { MachineLink } from "./MachineLink.ts";

const WAIT_MS = 24 * 3_600_000;
const FAILED_KEPT_MS = 7 * 24 * 3_600_000;
/** A connected machine takes a prompt at once. Until this passes, its sender sees it as sending. */
const ARRIVAL_MS = 5_000;
const MAX_PER_THREAD = 20;
const DELIVERY_PREFIX = "web-prompt:";

export const webPromptsMigration: SqlMigration = {
  id: "006_web_prompts",
  statements: [
    // `ends_at` is when a prompt stops waiting, and then when a failed one is forgotten.
    `CREATE TABLE IF NOT EXISTS web_prompts (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      text TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL,
      failure TEXT
    )`,
  ],
};

type Failure = NonNullable<WaitingPrompt["failure"]>;
type PromptRow = {
  id: string;
  thread_id: string;
  text: string;
  sent_at: number;
  failure: Failure | null;
};

export type PromptResult =
  | { readonly type: "delivered" | "waiting" | "full" }
  | { readonly type: "failed"; readonly failure: Failure };

export interface WebPromptsHost {
  /** Call after anything changed when to look again. */
  readonly wakeChanged: () => void;
  /** Call after the prompts that wait for a thread changed. */
  readonly changed: (threadId: string) => void;
}

/** Prompts an owner sends from the web, kept while the machine of their thread is off. */
export class WebPrompts {
  private readonly sql: SqlStorage;
  private readonly host: WebPromptsHost;
  /** Set by the owner of both. */
  link!: MachineLink;
  private readonly arriving = new Map<string, (result: PromptResult) => void>();
  constructor(ctx: DurableObjectState, host: WebPromptsHost) {
    this.sql = ctx.storage.sql;
    this.host = host;
  }

  async send(input: {
    readonly threadId: string;
    readonly text: string;
    readonly author: MessageAuthorAttribution;
  }): Promise<PromptResult> {
    const { threadId, text, author } = input;
    const waiting = this.rows(threadId).filter(({ failure }) => failure === null).length;
    if (waiting >= MAX_PER_THREAD) return { type: "full" };
    const id = crypto.randomUUID();
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO web_prompts VALUES (?, ?, ?, ?, ?, NULL)",
      id,
      threadId,
      author.text ?? text,
      now,
      now + WAIT_MS,
    );
    this.host.wakeChanged();
    const result = this.link.connected
      ? this.arrival(id)
      : Promise.resolve<PromptResult>({ type: "waiting" });
    this.link.deliver({
      id: DELIVERY_PREFIX + id,
      threadId: ThreadId.make(threadId),
      text,
      author,
      mode: "queue",
    });
    const { type } = await result;
    if (type === "waiting") this.host.changed(threadId);
    return result;
  }

  private arrival(id: string): Promise<PromptResult> {
    return new Promise((resolve) => {
      const finish = (result: PromptResult) => {
        clearTimeout(timer);
        this.arriving.delete(id);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ type: "waiting" }), ARRIVAL_MS);
      this.arriving.set(id, finish);
    });
  }

  private rows(threadId: string): ReadonlyArray<PromptRow> {
    return this.sql
      .exec<PromptRow>(
        "SELECT id, thread_id, text, sent_at, failure FROM web_prompts WHERE thread_id = ? ORDER BY sent_at, rowid",
        threadId,
      )
      .toArray();
  }

  waiting(threadId: string): ReadonlyArray<WaitingPrompt> {
    return this.rows(threadId)
      .filter(({ id }) => !this.arriving.has(id))
      .map(({ id, text, sent_at, failure }) => ({
        id,
        text,
        sentAt: new Date(sent_at).toISOString(),
        failure,
      }));
  }

  /** Takes a prompt back, or dismisses one that failed. False when it is gone already. */
  cancel(threadId: string, id: string): boolean {
    const row = this.rows(threadId).find((prompt) => prompt.id === id);
    if (row === undefined) return false;
    this.link.recall(DELIVERY_PREFIX + id);
    this.remove(row);
    return true;
  }

  private remove(row: PromptRow): void {
    this.sql.exec("DELETE FROM web_prompts WHERE id = ?", row.id);
    this.host.changed(row.thread_id);
    this.host.wakeChanged();
  }

  private fail(row: PromptRow, failure: Failure): void {
    this.sql.exec(
      "UPDATE web_prompts SET failure = ?, ends_at = ? WHERE id = ?",
      failure,
      Date.now() + FAILED_KEPT_MS,
      row.id,
    );
    this.host.changed(row.thread_id);
    this.host.wakeChanged();
  }

  delivered(delivery: Delivery, outcome: DeliveryOutcome): void {
    const row = this.rows(delivery.threadId).find(({ id }) => DELIVERY_PREFIX + id === delivery.id);
    if (row === undefined) return;
    const arrive = this.arriving.get(row.id);
    if (outcome.type === "accepted") {
      this.remove(row);
      arrive?.({ type: "delivered" });
      return;
    }
    const failure = outcome.type;
    // Its sender still looks at the composer, which gets the text back.
    if (arrive !== undefined) {
      this.remove(row);
      arrive({ type: "failed", failure });
      return;
    }
    this.fail(row, failure);
  }

  tick(): void {
    for (const row of this.sql
      .exec<PromptRow>(
        "SELECT id, thread_id, text, sent_at, failure FROM web_prompts WHERE ends_at <= ?",
        Date.now(),
      )
      .toArray()) {
      if (row.failure !== null) {
        this.remove(row);
        continue;
      }
      this.link.recall(DELIVERY_PREFIX + row.id);
      this.fail(row, "expired");
    }
  }

  nextWake(): number | null {
    return (
      this.sql
        .exec<{ at: number | null }>("SELECT MIN(ends_at) AS at FROM web_prompts")
        .toArray()[0]?.at ?? null
    );
  }

  forget(): void {
    this.sql.exec("DELETE FROM web_prompts");
  }
}
