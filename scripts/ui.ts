#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { build, createServer } from "vite-plus";

import { readLiveServerRuntimeState } from "../apps/server/src/serverRuntimeState.ts";

class UiError extends Schema.TaggedError<UiError>()("UiError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const webRoot = Effect.map(Path.Path, (path) => path.resolve(import.meta.dirname, "../apps/web"));

const viteOperation = <A>(message: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new UiError({ message, cause }) });

const encodeCommands = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
);

const decodePairing = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ pairUrl: Schema.String })),
);

const decodeSessions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        sessionId: Schema.String,
        method: Schema.String,
        client: Schema.Struct({ label: Schema.optional(Schema.String) }),
      }),
    ),
  ),
);

// The pairing link expires quickly, but the browser session it creates can last for weeks.
const revokePreview = Effect.fn("ui.revokePreview")(function* (cli: string, label: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sessions = yield* spawner
    .string(ChildProcess.make(cli, ["auth", "session", "list", "--json"]))
    .pipe(Effect.flatMap(decodeSessions));
  const own = sessions.find(
    (s) => s.method === "browser-session-cookie" && s.client.label === label,
  );
  if (!own) return;
  const status = yield* spawner.exitCode(
    ChildProcess.make(cli, ["auth", "session", "revoke", own.sessionId]),
  );
  if (status !== 0) return yield* new UiError({ message: "Could not revoke preview session." });
});

export const previewUi = Effect.fn("ui.preview")(function* (interactive: boolean) {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const home = env.D7_HOME?.trim() || path.join(yield* HostProcess.HomeDirectory, ".d7");
  const state = yield* readLiveServerRuntimeState(
    path.join(home, "userdata", "server-runtime.json"),
  );
  if (Option.isNone(state) || state.value.devUrl) {
    return yield* new UiError({ message: "Open Dockyard 7 with its local server enabled first." });
  }

  Object.assign(env, {
    T3CODE_SINGLE_ORIGIN_DEV: "1",
    T3CODE_DEV_WEB_HOST: "127.0.0.1",
    T3CODE_PORT: String(state.value.port),
    T3CODE_HOST: state.value.host ?? "127.0.0.1",
  });
  const root = yield* webRoot;
  const server = yield* Effect.acquireRelease(
    viteOperation("Could not create the Vite server.", () =>
      createServer({ root, server: { port: 0, host: "127.0.0.1" } }),
    ),
    (vite) => Effect.promise(() => vite.close()),
  );
  yield* viteOperation("Could not start Vite.", () => server.listen());
  const address = server.httpServer?.address();
  if (!address || typeof address === "string" || address.address !== "127.0.0.1") {
    return yield* new UiError({ message: "Could not start a local Vite server." });
  }
  const url = `http://127.0.0.1:${address.port}`;
  const session = `d7-ui-${address.port}`;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const browser = ["--session", session];
  const cli = path.join(home, "bin", "d7");
  const label = `${session}-${yield* Clock.currentTimeMillis}`;
  yield* Console.log(`Preview ${url} → Dockyard 7 on port ${state.value.port}`);
  yield* Console.log(`agent-browser ${browser.join(" ")} snapshot -i`);
  yield* Console.log(
    interactive
      ? "Actions affect the running app."
      : "Read-only preview. Use --interactive for Workstreams and edits.",
  );

  // Use the installed CLI so a newer checkout never opens the desktop database.
  const pairing = yield* spawner
    .string(
      ChildProcess.make(
        cli,
        [
          "auth",
          "pairing",
          "create",
          "--json",
          "--base-url",
          url,
          "--ttl",
          "2m",
          "--label",
          label,
          ...(interactive ? [] : ["--scope", "orchestration:read", "--scope", "filesystem:read"]),
        ],
        { stderr: "inherit" },
      ),
    )
    .pipe(
      Effect.flatMap((output) => decodePairing(output).pipe(Effect.option)),
      Effect.mapError(
        (cause) =>
          new UiError({
            cause,
            message: "Could not pair with Dockyard 7. Check the installed d7 CLI.",
          }),
      ),
    );

  if (Option.isNone(pairing))
    return yield* new UiError({ message: "The installed d7 CLI did not return a pairing URL." });

  yield* Effect.addFinalizer(() =>
    revokePreview(cli, label).pipe(
      Effect.catch(() => Effect.logWarning(`Revoke ${label} in Settings → Sharing & access.`)),
    ),
  );
  yield* Effect.addFinalizer(() =>
    spawner.exitCode(ChildProcess.make("agent-browser", [...browser, "close"])).pipe(Effect.ignore),
  );

  // The single-use URL must stay out of process arguments and terminal output.
  const commands = yield* encodeCommands([
    ["open", pairing.value.pairUrl],
    ["wait", "--fn", "location.pathname !== '/pair' && !location.hash.includes('token=')"],
  ]);
  const status = yield* spawner.exitCode(
    ChildProcess.make("agent-browser", [...browser, "--headed", "batch", "--bail"], {
      stdin: Stream.make(new TextEncoder().encode(commands)),
      stdout: "ignore",
      stderr: "ignore",
    }),
  );
  if (status !== 0)
    return yield* new UiError({
      message:
        "Could not open and pair the preview. Check that agent-browser and Chrome are installed.",
    });
  return yield* Effect.never;
});

export const buildUi = Effect.fn("ui.build")(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const web = yield* webRoot;
  const root = path.resolve(import.meta.dirname, "../.t3");
  (yield* HostProcess.Environment).T3CODE_SINGLE_ORIGIN_DEV = "1";
  yield* fs.makeDirectory(root, { recursive: true });
  const temp = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: "ui-build-" });
  const staged = path.join(temp, "next");
  const current = path.join(root, "desktop-ui");
  const previous = path.join(temp, "previous");
  yield* viteOperation("The UI build failed. The desktop frontend is unchanged.", () =>
    build({ root: web, build: { outDir: staged }, logLevel: "warn" }),
  );
  yield* fs.access(path.join(staged, "index.html"));

  // Desktop watches the directory and its parent. Only publish complete bundles.
  const replace = Effect.gen(function* () {
    const exists = yield* fs.exists(current);
    if (exists) yield* fs.rename(current, previous);
    yield* fs
      .rename(staged, current)
      .pipe(Effect.tapError(() => (exists ? fs.rename(previous, current) : Effect.void)));
  });
  yield* Effect.uninterruptible(replace);
  yield* Console.log(`First build only — View → Use Custom Frontend… → Trust and Use\n${current}`);
});

const cli = Command.make("ui").pipe(
  Command.withSubcommands([
    Command.make("preview", {
      interactive: Flag.Boolean("interactive").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Allow actions against your live Dockyard 7 server."),
      ),
    }).pipe(Command.withHandler(({ interactive }) => previewUi(interactive))),
    Command.make("build").pipe(Command.withHandler(() => buildUi())),
  ]),
);

if (import.meta.main) {
  Command.run(cli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
