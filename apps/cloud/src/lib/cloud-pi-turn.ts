import type { AssistantMessageEvent, Context, Message, Models } from "@earendil-works/pi-ai";
import type { PiToolResult, PiTurn } from "@t3tools/contracts/cloudPiProcess";
import type { DoSqlStorage } from "@t3tools/shared/doSqliteClient";
import type { DoWsRpcTurnInput } from "../../../server/src/cloudflare/doWsRpc.ts";
import type { Extension } from "./cloud-pi-tool.ts";

type ChatModel = NonNullable<ReturnType<Models["getModel"]>>;
type TranscriptEntry = {
  role: string;
  text: string;
  id: string;
  runId?: string | null;
  createdAt: { epochMilliseconds: number };
};

function readHistory(
  sql: DoSqlStorage,
  model: ChatModel,
  messages: readonly TranscriptEntry[],
  userId: string | null,
  runId: string,
) {
  const groups: Message[][] = [];
  let budget = Math.max(4096, (model.contextWindow - model.maxTokens) * 2);
  const boundary = messages.findIndex((m) => m.id === userId || m.runId === runId);
  for (const m of messages.slice(0, boundary < 0 ? messages.length : boundary).reverse()) {
    if (m.role !== "assistant" && m.role !== "user") continue;
    const timestamp = m.createdAt.epochMilliseconds;
    const group: Message[] = [];
    if (m.role === "user") group.push({ role: "user", content: m.text, timestamp });
    else {
      if (m.runId) {
        const rows = sql
          .exec(
            "SELECT result, step FROM d7_cloud_pi_steps WHERE run_id=? AND kind='model' ORDER BY step",
            m.runId,
          )
          .toArray();
        for (const row of rows) {
          const event: AssistantMessageEvent = JSON.parse(String(row.result));
          if (event.type !== "done") continue;
          group.push(event.message);
          for (const call of event.message.content) {
            if (call.type !== "toolCall") continue;
            const stored = sql
              .exec(
                "SELECT result FROM d7_cloud_pi_steps WHERE run_id=? AND kind='tool' AND step=? AND call_id=?",
                m.runId,
                row.step,
                call.id,
              )
              .toArray()[0];
            const result: PiToolResult | undefined = stored?.result
              ? JSON.parse(String(stored.result))
              : undefined;
            group.push({
              role: "toolResult",
              toolName: call.name,
              toolCallId: call.id,
              content: result?.output ?? [{ type: "text", text: "Interrupted" }],
              isError: result?.isError ?? !result,
              timestamp,
            });
          }
        }
      }
      // Threads created before the Linux runtime have only D7's projected chat transcript.
      if (group.length === 0 && m.text)
        group.push({
          role: "assistant",
          content: [{ type: "text", text: m.text }],
          timestamp,
          model: model.id,
          api: model.api,
          provider: model.provider,
          stopReason: "stop",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        });
    }
    budget -= JSON.stringify(group).length;
    if (budget < 0) break;
    groups.push(group);
  }
  return JSON.stringify(groups.reverse().flat());
}

export function createPiTurn(options: {
  sql: DoSqlStorage;
  input: Pick<DoWsRpcTurnInput, "threadId" | "runId" | "text" | "onAssistantDelta">;
  models: Pick<Models, "streamSimple">;
  model: ChatModel;
  extensions: Extension[];
  messages: readonly TranscriptEntry[];
  userId: string | null;
  signal: AbortSignal;
  assertActive: () => void;
}): PiTurn {
  const { sql, input, models, model, extensions, messages, userId, signal, assertActive } = options;
  const runId = String(input.runId);
  const tools = extensions.flatMap((e) => e.tools);
  // Keep an opaque provider cache key across guest restarts, including for existing threads.
  const stored = sql
    .exec("SELECT pi_session_id FROM d7_cloud_do_pi_sessions WHERE thread_id = ?", input.threadId)
    .toArray()[0];
  const sessionId = stored ? String(stored.pi_session_id) : crypto.randomUUID();
  if (!stored)
    sql.exec(
      "INSERT INTO d7_cloud_do_pi_sessions (thread_id,pi_session_id) VALUES (?,?)",
      input.threadId,
      sessionId,
    );
  let step = 0;
  let completedText = "";
  function completeStep(event: AssistantMessageEvent) {
    if (event.type !== "done") return;
    const text = event.message.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    if (text) completedText = completedText ? completedText + "\n\n" + text : text;
  }
  const cancelled = Promise.withResolvers<void>();
  signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
  return {
    runId,
    prompt: input.text,
    model: {
      provider: model.provider,
      id: model.id,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    },
    tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    instructions: extensions.flatMap((e) => e.sections.map((render) => render())).join("\n\n"),
    history: readHistory(sql, model, messages, userId, runId),
    cancelled: () => cancelled.promise,
    async generate(json) {
      assertActive();
      const index = ++step;
      const previous = sql
        .exec(
          "SELECT result FROM d7_cloud_pi_steps WHERE run_id=? AND kind='model' AND step=?",
          runId,
          index,
        )
        .toArray()[0];
      if (previous) {
        const value = String(previous.result);
        completeStep(JSON.parse(value));
        return value;
      }
      const context: Context = JSON.parse(json);
      const stream = models.streamSimple(model, context, { signal, sessionId });
      let text = completedText ? completedText + "\n\n" : "";
      let last = 0;
      for await (const event of stream) {
        signal.throwIfAborted();
        if (event.type === "text_delta") {
          text += event.delta;
          if (performance.now() - last >= 75) {
            last = performance.now();
            await input.onAssistantDelta?.(text);
          }
        }
        if (event.type === "done" || event.type === "error") {
          assertActive();
          const value = JSON.stringify(event);
          sql.exec(
            "INSERT INTO d7_cloud_pi_steps(run_id,kind,step,call_id,result) VALUES(?,'model',?,'',?)",
            runId,
            index,
            value,
          );
          const before = completedText;
          completeStep(event);
          if (
            completedText !== before &&
            event.type === "done" &&
            event.message.content.some((part) => part.type === "toolCall")
          ) {
            await input.onAssistantDelta?.(completedText);
          }
          return value;
        }
      }
      throw new Error("Model stream ended without a response");
    },
    async execute(id, name, args) {
      assertActive();
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error("Unknown Cloud tool");
      const previous = sql
        .exec(
          "SELECT result FROM d7_cloud_pi_steps WHERE run_id=? AND kind='tool' AND step=? AND call_id=?",
          runId,
          step,
          id,
        )
        .toArray()[0];
      if (previous?.result) return JSON.parse(String(previous.result));
      // Reserve before a side effect. Recovery never repeats an operation with an unknown outcome.
      if (tool.replay === "unsafe") {
        sql.exec(
          "INSERT INTO d7_cloud_pi_steps(run_id,kind,step,call_id) VALUES(?,'tool',?,?)",
          runId,
          step,
          id,
        );
      }
      let result: PiToolResult;
      try {
        result = await tool.execute(args, {
          conversationId: String(input.threadId),
          callId: runId + "-" + id,
        });
      } catch (error) {
        result = {
          output: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
      assertActive();
      sql.exec(
        "INSERT OR REPLACE INTO d7_cloud_pi_steps(run_id,kind,step,call_id,result) VALUES(?,'tool',?,?,?)",
        runId,
        step,
        id,
        JSON.stringify(result),
      );
      return result;
    },
  };
}
