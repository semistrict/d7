import type { LiveVoiceTranscriptEntry } from "./liveVoiceStore";

/**
 * Holds a spoken approval until Orb has said something and the user has then replied, so neither
 * a misheard request nor text inside a thread can approve anything on its own.
 */
export class SpokenApprovalGate {
  private asked: { readonly key: string; readonly heard: ReadonlyMap<string, number> } | null =
    null;

  /** True once per read-back the user replied to. A false result starts, or keeps, the wait. */
  public confirm(key: string, transcript: ReadonlyArray<LiveVoiceTranscriptEntry>): boolean {
    if (this.asked?.key !== key) {
      this.asked = {
        key,
        heard: new Map(
          transcript.flatMap((entry) =>
            entry.kind === "tool" ? [] : [[entry.id, entry.text.length] as const],
          ),
        ),
      };
      return false;
    }
    const { heard } = this.asked;
    // Orb's turn may already be streaming when it asks, so growth counts for it.
    const readBack = transcript.findIndex(
      (entry) => entry.kind === "assistant" && entry.text.length > (heard.get(entry.id) ?? 0),
    );
    const replied =
      readBack !== -1 &&
      transcript
        .slice(readBack + 1)
        .some((entry) => entry.kind === "user" && !heard.has(entry.id) && entry.text.trim() !== "");
    if (replied) this.asked = null;
    return replied;
  }
}
