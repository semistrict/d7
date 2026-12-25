/** Linux's disk lives in this site's private file system, which one tab at a time can open. */
import { showProgress, showProgressButton } from "./progress.ts";

const LOCK_NAME = "rekernel-opfs-owner-v1";

interface TakeoverMessage {
  readonly type: "takeover";
}

function isTakeover(data: unknown): data is TakeoverMessage {
  return typeof data === "object" && data !== null && "type" in data && data.type === "takeover";
}

/** Requests the lock and, once granted, keeps it until the page goes away. */
function holdLock(options: LockOptions): Promise<boolean> {
  return new Promise((resolve, reject) => {
    navigator.locks
      .request(LOCK_NAME, options, (lock) => {
        resolve(lock !== null);
        return lock === null ? undefined : new Promise<never>(() => {});
      })
      .catch(reject);
  });
}

async function waitForTurn(channel: BroadcastChannel): Promise<void> {
  showProgress(
    "Already open in another tab",
    "Only one tab at a time can use Linux's disk. Close the other tab, or continue here.",
  );
  const removeButton = showProgressButton(
    "Take over in this tab",
    "Waiting for the other tab…",
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A BroadcastChannel never leaves this origin.
    () => channel.postMessage({ type: "takeover" } satisfies TakeoverMessage),
  );
  for (;;) {
    const turn = new AbortController();
    // Another waiting tab wants to go first: line up again, behind it.
    channel.onmessage = ({ data }) => {
      if (isTakeover(data)) turn.abort();
    };
    try {
      await holdLock({ signal: turn.signal });
      break;
    } catch (error) {
      if (!turn.signal.aborted) throw error;
    }
  }
  removeButton();
}

/**
 * Resolves once this tab may open the disk. `onTakeover` runs when another tab asks for it; it has
 * to end in a reload, which releases the lock and puts this tab in line behind the other one.
 */
export async function claimDisk(onTakeover: () => void): Promise<void> {
  const channel = new BroadcastChannel(LOCK_NAME);
  if (!(await holdLock({ ifAvailable: true }))) await waitForTurn(channel);
  channel.onmessage = ({ data }) => {
    if (isTakeover(data)) onTakeover();
  };
}
