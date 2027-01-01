/**
 * Keeps what a rollback cannot undo out of an open storage transaction: socket sends, changes to
 * state in memory, and calls to other Durable Objects. They run on commit, and a rollback drops
 * them. The transaction holds this object's input gate, so another object that calls back would
 * deadlock.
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

  /** Inside another transaction it is a savepoint, so its rollback leaves the outer one open. */
  async transaction<A>(storage: DurableObjectStorage, body: () => Promise<A>): Promise<A> {
    const own: Array<() => unknown> = [];
    const { result, outer } = await storage.transaction(async () => {
      const outer = this.waiting;
      this.waiting = own;
      try {
        return { result: await body(), outer };
      } finally {
        this.waiting = outer;
      }
    });
    if (outer) {
      outer.push(...own);
      return result;
    }
    for (const effect of own) {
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
