export type OpenAiResponseTriggerReason = "tool_output" | "user_text" | "notification" | "greeting";

export interface OpenAiTruncatePayload {
  readonly item_id: string;
  readonly content_index: 0;
  readonly audio_end_ms: number;
}

export class OpenAiResponseSequencer {
  private responseActive = false;
  private audioBufferActive = false;
  private pendingCreateEventId: string | null = null;
  private pendingCreateReason: OpenAiResponseTriggerReason | null = null;
  private queuedReason: OpenAiResponseTriggerReason | null = null;
  private eventCounter = 0;
  private activeAssistantItemId: string | null = null;
  private audioPlaybackStartedAtMs: number | null = null;
  private rearmedInCurrentResponse = false;

  public get isResponseActive(): boolean {
    return this.responseActive;
  }

  public get isAudioBufferActive(): boolean {
    return this.audioBufferActive;
  }

  public get hasQueuedCreate(): boolean {
    return this.queuedReason !== null;
  }

  public requestCreate(reason: OpenAiResponseTriggerReason): void {
    // Preserve higher-priority tool_output / user_text over greeting/notification.
    if (
      this.queuedReason === "tool_output" ||
      (this.queuedReason === "user_text" && reason !== "tool_output")
    ) {
      return;
    }
    this.queuedReason = reason;
  }

  public clearQueuedCreate(): void {
    this.queuedReason = null;
  }

  public tryDispatch(options: {
    readonly pendingTools: number;
    readonly blocked: boolean;
  }): { readonly eventId: string; readonly reason: OpenAiResponseTriggerReason } | null {
    if (
      this.queuedReason === null ||
      options.blocked ||
      options.pendingTools > 0 ||
      this.responseActive ||
      this.audioBufferActive ||
      this.pendingCreateEventId !== null
    ) {
      return null;
    }
    const reason = this.queuedReason;
    this.queuedReason = null;
    this.eventCounter += 1;
    const eventId = `t3_resp_create_${this.eventCounter}`;
    this.pendingCreateEventId = eventId;
    this.pendingCreateReason = reason;
    this.responseActive = true;
    return { eventId, reason };
  }

  public onResponseCreated(): void {
    this.responseActive = true;
    this.pendingCreateEventId = null;
    this.pendingCreateReason = null;
    this.rearmedInCurrentResponse = false;
  }

  public onResponseDone(): void {
    this.responseActive = false;
    this.pendingCreateEventId = null;
    this.pendingCreateReason = null;
    this.rearmedInCurrentResponse = false;
  }

  public onAssistantItemActivity(itemId: string | undefined): void {
    if (itemId) {
      this.activeAssistantItemId = itemId;
    }
  }

  public onAudioBufferStarted(nowMs: number): void {
    this.audioBufferActive = true;
    this.audioPlaybackStartedAtMs = nowMs;
  }

  public onAudioBufferStopped(): void {
    this.audioBufferActive = false;
    this.audioPlaybackStartedAtMs = null;
    this.activeAssistantItemId = null;
  }

  public onSpeechStarted(nowMs: number): OpenAiTruncatePayload | null {
    // User barge-in supersedes any queued greeting or background notification; server VAD
    // will generate the response to the user's new utterance (only tool_output stays queued).
    if (this.queuedReason !== "tool_output") {
      this.queuedReason = null;
    }

    if (
      !this.audioBufferActive ||
      this.audioPlaybackStartedAtMs === null ||
      this.activeAssistantItemId === null
    ) {
      return null;
    }

    const elapsedMs = Math.max(0, Math.round(nowMs - this.audioPlaybackStartedAtMs));
    const payload: OpenAiTruncatePayload = {
      item_id: this.activeAssistantItemId,
      content_index: 0,
      audio_end_ms: elapsedMs,
    };
    this.audioPlaybackStartedAtMs = null;
    this.activeAssistantItemId = null;
    return payload;
  }

  public onAlreadyActiveResponseError(eventId?: string): boolean {
    const matchesPending =
      this.pendingCreateEventId !== null && (!eventId || eventId === this.pendingCreateEventId);
    const rejectedReason = matchesPending ? this.pendingCreateReason : null;
    if (matchesPending) {
      this.pendingCreateEventId = null;
      this.pendingCreateReason = null;
    }
    this.responseActive = true;

    // Only defer a follow-up response once when a real tool output or user text collided
    // with an already-active response on the wire; never re-arm greetings/notifications
    // or double-rearm within the same active response.
    if (
      !this.rearmedInCurrentResponse &&
      (rejectedReason === "tool_output" || rejectedReason === "user_text")
    ) {
      this.rearmedInCurrentResponse = true;
      this.requestCreate(rejectedReason);
      return true;
    }
    return false;
  }

  public reset(): void {
    this.responseActive = false;
    this.audioBufferActive = false;
    this.pendingCreateEventId = null;
    this.pendingCreateReason = null;
    this.queuedReason = null;
    this.activeAssistantItemId = null;
    this.audioPlaybackStartedAtMs = null;
    this.rearmedInCurrentResponse = false;
  }
}
