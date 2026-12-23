import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as ThreadTerminals from "../../../terminal/ThreadTerminals.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TerminalToolkit } from "./tools.ts";

const toFailure = (error: ThreadTerminals.ThreadTerminalsError | OrchestratorMcpFailure) =>
  error._tag === "ThreadTerminalsError"
    ? new OrchestratorMcpFailure({
        code: error.reason === "invalid" ? "invalid_request" : "orchestration_error",
        message: error.message,
      })
    : error;

const callingThreadId = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
  Effect.map(({ thread }) => thread.threadId),
);

const waitOption = Effect.fnUntraced(function* (params: {
  readonly waitFor?: "idle" | "text" | "exit";
  readonly waitText?: string;
}) {
  const waitFor = params.waitFor ?? (params.waitText === undefined ? undefined : "text");
  if (waitFor !== "text") return waitFor === undefined ? undefined : { for: waitFor };
  if (params.waitText === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass `waitText` with `waitFor: text`.",
    });
  }
  return { for: "text" as const, text: params.waitText };
});

export const layer = McpToolAccess.toLayer(
  TerminalToolkit,
  Effect.gen(function* () {
    const terminals = yield* ThreadTerminals.ThreadTerminals;
    return {
      terminal_list: McpToolAccess.readsAsCaller(() =>
        Effect.gen(function* () {
          const listed = yield* terminals.list(yield* callingThreadId);
          return {
            terminals: listed.terminals.map((terminal) => ({
              terminalId: terminal.terminalId,
              label: terminal.label,
              cwd: terminal.cwd,
              status: terminal.status,
              exitCode: terminal.exitCode,
              busy: terminal.hasRunningSubprocess,
            })),
            layout: listed.layout,
          };
        }),
      ),
      terminal_open: McpToolAccess.controlsOwnTerminals((params, check) =>
        Effect.gen(function* () {
          const threadId = yield* callingThreadId;
          const wait = yield* waitOption(params);
          return yield* terminals.open({ ...params, threadId, wait }, check);
        }).pipe(Effect.mapError(toFailure)),
      ),
      terminal_read: McpToolAccess.readsAsCaller((params) =>
        Effect.gen(function* () {
          const threadId = yield* callingThreadId;
          const wait = yield* waitOption(params);
          return yield* terminals.read({ ...params, threadId, wait });
        }).pipe(Effect.mapError(toFailure)),
      ),
      terminal_write: McpToolAccess.controlsOwnTerminals((params, check) =>
        Effect.gen(function* () {
          const threadId = yield* callingThreadId;
          const wait = yield* waitOption(params);
          return yield* terminals.write({ ...params, threadId, wait }, check);
        }).pipe(Effect.mapError(toFailure)),
      ),
      terminal_show: McpToolAccess.actsAsCaller(({ terminalId, visible }) =>
        Effect.gen(function* () {
          const threadId = yield* callingThreadId;
          return {
            layout: yield* terminals.show({ threadId, terminalId, visible: visible ?? true }),
          };
        }).pipe(Effect.mapError(toFailure)),
      ),
      terminal_clear: McpToolAccess.controlsOwnTerminals(({ terminalId }) =>
        Effect.gen(function* () {
          yield* terminals.clear({ threadId: yield* callingThreadId, terminalId });
          return { terminalId };
        }).pipe(Effect.mapError(toFailure)),
      ),
      terminal_close: McpToolAccess.controlsOwnTerminals(({ terminalId }) =>
        Effect.gen(function* () {
          yield* terminals.close({ threadId: yield* callingThreadId, terminalId });
          return { terminalId };
        }).pipe(Effect.mapError(toFailure)),
      ),
    };
  }),
);
