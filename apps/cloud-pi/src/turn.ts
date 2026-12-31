import type { AssistantMessageEvent, Message } from "@earendil-works/pi-ai";
import type { PiProcess, PiTurn } from "@t3tools/contracts/cloudPiProcess";
import type { start } from "virtual:pi-rpc";

export async function runTurn(
  pi: ReturnType<typeof start>,
  io: PiProcess,
  turn: PiTurn,
  signal: AbortSignal,
) {
  const cwd = io.cwd;
  const settingsManager = pi.SettingsManager.inMemory();
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir: "/tmp/agent",
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noThemes: true,
    noSkills: true,
    noPromptTemplates: true,
    appendSystemPrompt: [turn.instructions],
  });
  await resourceLoader.reload();
  const modelRuntime = await pi.ModelRuntime.create();
  const model = modelRuntime.getModel("d7", turn.model.id);
  if (!model) throw new Error("Cloud model is unavailable.");
  const sessionManager = pi.SessionManager.inMemory(cwd);
  const history: Message[] = JSON.parse(turn.history);
  for (const message of history) sessionManager.appendMessage(message);
  const { session } = await pi.createAgentSession({
    cwd,
    model,
    modelRuntime,
    settingsManager,
    sessionManager,
    resourceLoader,
    tools: turn.tools.map((tool) => tool.name),
    customTools: turn.tools.map((tool) => ({
      ...tool,
      label: tool.name,
      // Pi says "(none)" if every snippet is omitted. Full descriptions are in the tool schemas.
      ...(tool.name === "bash" ? { promptSnippet: "Run a Linux shell command" } : {}),
      async execute(id, args) {
        signal.throwIfAborted();
        const result = await turn.execute(id, tool.name, args);
        if (result.isError)
          throw new Error(
            result.output.map((item) => (item.type === "text" ? item.text : "")).join("\n"),
          );
        return { content: result.output, details: result.details };
      },
    })),
  });
  // The machine streams deltas directly to subscribers and keeps provider credentials
  // outside the guest. Pi consumes the terminal event and owns the tool loop.
  session.agent.streamFunction = async (_model, context) => {
    signal.throwIfAborted();
    const event: AssistantMessageEvent = JSON.parse(await turn.generate(JSON.stringify(context)));
    if (event.type !== "done" && event.type !== "error")
      throw new Error("Incomplete model response");
    const stream = pi.createAssistantMessageEventStream();
    stream.push(event);
    return stream;
  };
  const abort = () => {
    void session.abort();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    session.setAutoRetryEnabled(false);
    session.setAutoCompactionEnabled(false);
    const startIndex = session.messages.length;
    await session.prompt(turn.prompt);
    const last = session.messages.at(-1);
    if (last?.role !== "assistant") throw new Error("Pi returned no assistant message");
    if (last.stopReason === "error" || last.stopReason === "aborted")
      throw new Error(last.errorMessage || last.stopReason);
    const text = session.messages
      .slice(startIndex)
      .flatMap((message) =>
        message.role === "assistant"
          ? [message.content.map((part) => (part.type === "text" ? part.text : "")).join("")]
          : [],
      )
      .filter(Boolean)
      .join("\n\n");
    await io.write(new TextEncoder().encode(text), false);
    return 0;
  } finally {
    signal.removeEventListener("abort", abort);
    session.dispose();
  }
}
