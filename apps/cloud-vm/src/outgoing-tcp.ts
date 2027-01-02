import type { connect } from "cloudflare:sockets";

/** How `connect` fails for Cloudflare's own addresses, which it opens no connection to, whatever the port. */
const REFUSED_BY_CLOUDFLARE = "cannot connect to the specified address";

/** `connect` for the guest, whose programs learn no more than that a connection was refused. */
export class OutgoingTcp {
  readonly #listeners = new Set<(address: string) => void>();
  readonly #open: typeof connect;

  constructor(open: typeof connect) {
    this.#open = open;
  }

  readonly connect: typeof connect = (address, options) => {
    const socket = this.#open(address, options);
    socket.opened.catch((error: unknown) => {
      if (!String(error).includes(REFUSED_BY_CLOUDFLARE)) return;
      const host = typeof address === "string" ? address : address.hostname;
      for (const listener of this.#listeners) listener(host);
    });
    return socket;
  };

  /** Runs a command, and adds to what it printed which connections Cloudflare refused meanwhile: its own or another's. */
  async explainRefusals<Result extends { readonly stderr: string }>(
    run: () => Promise<Result>,
  ): Promise<Result> {
    const refused = new Set<string>();
    const listener = (address: string) => void refused.add(address);
    this.#listeners.add(listener);
    try {
      const result = await run();
      if (refused.size === 0) return result;
      const { stderr } = result;
      const separator = stderr && !stderr.endsWith("\n") ? "\n" : "";
      const note = `Cloud machines cannot connect to sites behind Cloudflare. Refused while this command ran: ${[...refused].join(", ")}.`;
      return { ...result, stderr: `${stderr}${separator}${note}\n` };
    } finally {
      this.#listeners.delete(listener);
    }
  }
}
