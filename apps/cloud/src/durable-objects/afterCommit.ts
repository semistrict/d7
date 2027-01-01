/**
 * Keeps socket sends and calls to other Durable Objects out of an open storage transaction: they run
 * on commit, and a rollback drops them. The transaction holds this object's input gate, so another
 * object that calls back would deadlock.
 */
export class AfterCommit {
  private waiting: Array<() => unknown> | null = null;

  /** Ends when the effect has, or at once if it has to wait for a commit. */
  async run(effect: () => unknown): Promise<void> {
    if (this.waiting) this.waiting.push(effect);
    else await effect();
  }

  /** For effects nothing waits for, which so keep their place in the caller's own turn. */
  send(effect: () => void): void {
    if (this.waiting) this.waiting.push(effect);
    else effect();
  }

  assertClosed(what: string): void {
    if (this.waiting) throw new Error(`${what} cannot be reached inside a transaction.`);
  }

  async transaction<A>(storage: DurableObjectStorage, body: () => Promise<A>): Promise<A> {
    let committed: ReadonlyArray<() => unknown> = [];
    const result = await storage.transaction(async () => {
      const waiting: Array<() => unknown> = [];
      this.waiting = waiting;
      try {
        const value = await body();
        committed = waiting;
        return value;
      } finally {
        this.waiting = null;
      }
    });
    for (const effect of committed) {
      try {
        await effect();
      } catch (cause) {
        // What they announce is already saved, so none of them may fail the transaction or the next.
        console.error("An effect after a commit failed", cause);
      }
    }
    return result;
  }
}
