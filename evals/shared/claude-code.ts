// oxlint-disable effecttsgo/node-builtin-import -- the HTTP server layer takes a node:http server
/**
 * Runs a sample in the installed Claude Code CLI instead of on the Messages API, so it uses the
 * CLI's own login, such as a Claude subscription. The CLI gets T3's tools from an MCP server in this
 * process, and only file tools of its own, in a throwaway directory.
 */
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** The CLI's own tools a sample gets. None runs a command: no simulator stands between it and this machine. */
export const CLAUDE_CODE_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write", "Agent", "ToolSearch"];
/** All the CLI sees of this process's environment: its login, and never an API key or endpoint. */
const CLI_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TMPDIR",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
];
const TIMEOUT = "5 minutes";

export class ClaudeCodeError extends Schema.TaggedError<ClaudeCodeError>()("ClaudeCodeError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `Claude Code could not run the sample: ${this.reason}`;
  }
}

type McpTool = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly _meta?: Readonly<Record<string, unknown>>;
};
type McpAnswer = { readonly text: string; readonly isError: boolean };

const RpcRequest = Schema.Struct({
  id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.String,
  params: Schema.optional(
    Schema.Struct({
      protocolVersion: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
      arguments: Schema.optional(Schema.Unknown),
    }),
  ),
});

/** Serves `tools` over MCP on a local port until the scope closes, and returns the URL. */
export const serveMcp = Effect.fn("evals.serveMcp")(function* <E, R>(
  tools: ReadonlyArray<McpTool>,
  call: (name: string, input: unknown) => Effect.Effect<McpAnswer, E, R>,
) {
  const server = yield* NodeHttpServer.make(() => NodeHttp.createServer(), {
    port: 0,
    host: "127.0.0.1",
  });
  const answer = Effect.fnUntraced(function* ({ method, params }: typeof RpcRequest.Type) {
    switch (method) {
      case "initialize":
        return {
          result: {
            protocolVersion: params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "t3-code", version: "eval" },
          },
        };
      case "ping":
        return { result: {} };
      case "tools/list":
        return { result: { tools } };
      case "tools/call": {
        const { text, isError } = yield* call(params?.name ?? "", params?.arguments ?? {});
        return { result: { content: [{ type: "text", text }], isError } };
      }
      default:
        return { error: { code: -32601, message: `Unknown method ${method}` } };
    }
  });
  yield* server.serve(
    Effect.gen(function* () {
      const { method } = yield* HttpServerRequest.HttpServerRequest;
      // The server never starts a message, so it offers no event stream.
      if (method !== "POST") return HttpServerResponse.empty({ status: 405 });
      const request = yield* HttpServerRequest.schemaBodyJson(RpcRequest);
      if (request.id === undefined) return HttpServerResponse.empty({ status: 202 });
      const reply = yield* answer(request);
      return yield* HttpServerResponse.json({ jsonrpc: "2.0", id: request.id, ...reply });
    }).pipe(Effect.orDie),
  );
  if (server.address._tag === "UnixPathAddress")
    return yield* new ClaudeCodeError({ reason: "the tool server has no port" });
  return `http://127.0.0.1:${server.address.port}/mcp`;
});

const Block = Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
const TokenCount = Schema.optional(Schema.NullOr(Schema.Number));
const StreamEvent = Schema.Struct({
  type: Schema.String,
  subtype: Schema.optional(Schema.String),
  /** Set on a subagent's messages, which are not the graded agent's. */
  parent_tool_use_id: Schema.optional(Schema.NullOr(Schema.String)),
  mcp_servers: Schema.optional(Schema.Array(Schema.Struct({ status: Schema.String }))),
  message: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      content: Schema.Union([Schema.String, Schema.Array(Block)]),
    }),
  ),
  is_error: Schema.optional(Schema.Boolean),
  result: Schema.optional(Schema.String),
  /** At API prices, also on a subscription. */
  total_cost_usd: Schema.optional(Schema.Number),
  duration_ms: Schema.optional(Schema.Number),
  usage: Schema.optional(
    Schema.Struct({
      input_tokens: Schema.Number,
      output_tokens: Schema.Number,
      cache_creation_input_tokens: TokenCount,
      cache_read_input_tokens: TokenCount,
    }),
  ),
});
type StreamEvent = typeof StreamEvent.Type;
const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(StreamEvent));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** The agent's turns from the CLI's event stream: each model response's blocks, and tool results. */
export const readTurns = (events: ReadonlyArray<StreamEvent>) => {
  const responses = new Map<string, Array<typeof Block.Type>>();
  const results: Array<typeof Block.Type> = [];
  for (const { type, message, parent_tool_use_id } of events) {
    if (message === undefined || typeof message.content === "string" || parent_tool_use_id)
      continue;
    // The CLI prints a response one block at a time, each under the response's id.
    if (type === "assistant") {
      const id = message.id ?? "";
      responses.set(id, [...(responses.get(id) ?? []), ...message.content]);
    }
    if (type === "user") {
      results.push(...message.content.filter((block) => block.type === "tool_result"));
    }
  }
  return { responses: [...responses.values()], results };
};

/** Runs one prompt to the end of the agent's turn or `maxTurns`. */
export const runClaudeCode = Effect.fn("evals.runClaudeCode")(function* (options: {
  readonly prompt: string;
  /** What T3 appends to Claude Code's system prompt. */
  readonly append: string;
  readonly model: string;
  readonly effort: string;
  readonly maxTurns: number;
  /** Files of the throwaway project, by path relative to it. */
  readonly files: Readonly<Record<string, string>> | undefined;
  readonly mcpUrl: string;
  /** The CLI's own tools. Without `ToolSearch`, the MCP tools are loaded up front. */
  readonly tools?: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // The agent reports real paths, and macOS's temporary directory is a link.
  const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-eval-app-" }));
  yield* Effect.forEach(Object.entries(options.files ?? {}), ([name, content]) => {
    const file = path.join(cwd, name);
    return fs
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(file, content)));
  });
  const mcpConfig = yield* encodeJson({
    mcpServers: { "t3-code": { type: "http", url: options.mcpUrl } },
  });
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "claude",
      [
        "--print",
        "--verbose",
        "--output-format=stream-json",
        "--no-session-persistence",
        `--model=${options.model}`,
        `--effort=${options.effort}`,
        `--max-turns=${options.maxTurns}`,
        `--append-system-prompt=${options.append}`,
        // The user's settings, instructions, MCP servers and other files stay out of the sample.
        "--restricted",
        "--setting-sources=",
        "--strict-mcp-config",
        `--mcp-config=${mcpConfig}`,
        `--tools=${(options.tools ?? CLAUDE_CODE_TOOLS).join(",")}`,
        "--allowedTools=mcp__t3-code",
        "--permission-mode=acceptEdits",
      ],
      {
        cwd,
        env: Object.fromEntries(
          CLI_ENV.flatMap((name) => {
            const value = process.env[name];
            return value === undefined ? [] : [[name, value]];
          }),
        ),
        extendEnv: false,
        stdin: { stream: Stream.encodeText(Stream.make(options.prompt)) },
        forceKillAfter: "2 seconds",
      },
    ),
  );
  const [events, stderr] = yield* Effect.all(
    [
      child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter((line) => line.trim() !== ""),
        Stream.mapEffect((line) => decodeEvent(line)),
        Stream.runCollect,
      ),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.timeoutOrElse({
      duration: TIMEOUT,
      orElse: () => Effect.fail(new ClaudeCodeError({ reason: `no result in ${TIMEOUT}` })),
    }),
  );
  const end = events.find((event) => event.type === "result");
  const connected = events.some((event) =>
    event.mcp_servers?.some(({ status }) => status === "connected"),
  );
  const capped = end?.subtype === "error_max_turns";
  const error =
    end === undefined
      ? stderr.trim() || "it ended without a result"
      : end.is_error === true && !capped
        ? (end.result ?? end.subtype ?? "unknown error")
        : // Without T3's tools the agent could not have passed, which says nothing about T3's text.
          !connected
          ? "it did not connect to T3's tools"
          : undefined;
  return {
    ...readTurns(events),
    cwd,
    stopReason: capped ? "max_steps" : "end_turn",
    usage: end?.usage,
    costUsd: end?.total_cost_usd,
    durationMs: end?.duration_ms,
    answer: end?.result ?? "",
    error,
  };
});
