import type { PiProcess } from "@t3tools/contracts/cloudPiProcess";

interface PiEvent {
  type: string;
  success?: boolean;
  error?: string;
  message?: { role?: string; content?: { type: string; text?: string }[]; errorMessage?: string };
}

export function printOutput(io: Pick<PiProcess, "write">, finish: () => void) {
  let status = 0;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let pending = "";
  return {
    get status() {
      return status;
    },
    async write(chunk?: Uint8Array) {
      const lines = (pending + decoder.decode(chunk, { stream: chunk !== undefined })).split("\n");
      pending = chunk === undefined ? "" : lines.pop()!;
      for (const line of lines) await handleEvent(line);
    },
  };
  async function handleEvent(line: string) {
    if (!line.trim()) return;
    const event: PiEvent = JSON.parse(line);
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const text = event.message.content
        ?.filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      if (text) await io.write(encoder.encode(text + "\n"), false);
      if (event.message.errorMessage) {
        status = 1;
        await io.write(encoder.encode(event.message.errorMessage + "\n"), true);
      }
    }
    if (event.type === "response" && event.success === false) {
      status = 1;
      await io.write(encoder.encode((event.error ?? "Pi prompt failed") + "\n"), true);
      finish();
    }
    if (event.type === "agent_settled") finish();
  }
}
