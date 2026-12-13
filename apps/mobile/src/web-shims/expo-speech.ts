export function speak(
  text: string,
  options?: {
    language?: string;
    rate?: number;
    pitch?: number;
    onDone?: () => void;
    onStopped?: () => void;
    onError?: (error: unknown) => void;
  },
): void {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) {
    options?.onDone?.();
    return;
  }
  const utterance = new SpeechSynthesisUtterance(text);
  if (options?.language) utterance.lang = options.language;
  if (options?.rate) utterance.rate = options.rate;
  if (options?.pitch) utterance.pitch = options.pitch;
  utterance.onend = () => options?.onDone?.();
  utterance.onerror = (e) => options?.onError?.(e);
  window.speechSynthesis.speak(utterance);
}

export async function stop(): Promise<void> {
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}

export async function pause(): Promise<void> {
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.pause();
  }
}

export async function resume(): Promise<void> {
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.resume();
  }
}

export async function isSpeakingAsync(): Promise<boolean> {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return false;
  return window.speechSynthesis.speaking;
}

export async function getAvailableVoicesAsync() {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return [];
  return window.speechSynthesis.getVoices().map((v) => ({
    identifier: v.voiceURI,
    name: v.name,
    language: v.lang,
    quality: "Default",
  }));
}
