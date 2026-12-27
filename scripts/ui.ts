#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cookies from "effect/http/Cookies";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { build, createServer } from "vite-plus";

import { readLiveServerRuntimeState } from "../apps/server/src/serverRuntimeState.ts";
import { connectRpc } from "./lib/connectRpc.ts";

class UiError extends Schema.TaggedError<UiError>()("UiError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const webRoot = Effect.map(Path.Path, (path) => path.resolve(import.meta.dirname, "../apps/web"));

const viteOperation = <A>(message: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new UiError({ message, cause }) });

const decodeOperator = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ sessionId: Schema.String, token: Schema.String })),
);

const decodePairing = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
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
  yield* revokeSession(cli, own.sessionId);
});

const revokeSession = Effect.fn("ui.revokeSession")(function* (cli: string, sessionId: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const status = yield* spawner.exitCode(
    ChildProcess.make(cli, ["auth", "session", "revoke", sessionId]),
  );
  if (status !== 0) return yield* new UiError({ message: "Could not revoke preview session." });
});

// Only the launcher controls tabs. The page itself can stay read-only.
const browserClient = Effect.fn("ui.browserClient")(function* (cli: string, origin: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const session = yield* Effect.acquireRelease(
    spawner
      .string(
        ChildProcess.make(cli, [
          "auth",
          "session",
          "issue",
          "--scope",
          "preview:operate",
          "--ttl",
          "1m",
          "--json",
        ]),
      )
      .pipe(Effect.flatMap(decodeOperator)),
    ({ sessionId }) => revokeSession(cli, sessionId).pipe(Effect.ignore),
  );
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.bearerToken(session.token),
        HttpClientRequest.setHeader(
          ORCHESTRATION_PROTOCOL_HEADER,
          String(ORCHESTRATION_PROTOCOL_VERSION),
        ),
      ),
    ),
    HttpClient.filterStatusOk,
  );
  return yield* connectRpc(http, origin);
});

export const previewUi = Effect.fn("ui.preview")(function* (interactive: boolean, thread?: string) {
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const id = thread?.trim() || env.T3CODE_THREAD_ID?.trim();
  if (!id)
    return yield* new UiError({
      message: "Run Preview UI from a Dockyard 7 thread or pass --thread <id>.",
    });
  const threadId = ThreadId.make(id);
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
  const entry = `/launch/${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`;
  let cookies: string[] | undefined;
  const server = yield* Effect.acquireRelease(
    viteOperation("Could not create the Vite server.", () =>
      createServer({
        root,
        server: { port: 0, host: "127.0.0.1" },
        plugins: [
          {
            name: "d7-preview-launch",
            configureServer(vite) {
              // Never put pairing credentials in a tab URL, browser history or terminal output.
              vite.middlewares.use((req, res, next) => {
                if (req.method !== "GET" || req.url !== entry || !cookies) return next();
                res.writeHead(303, {
                  Location: "/",
                  "Set-Cookie": cookies,
                  "Cache-Control": "no-store",
                  "Referrer-Policy": "no-referrer",
                });
                cookies = undefined;
                res.end();
              });
            },
          },
        ],
      }),
    ),
    (vite) => Effect.promise(() => vite.close()),
  );
  yield* viteOperation("Could not start Vite.", () => server.listen());
  const address = server.httpServer?.address();
  if (!address || typeof address === "string" || address.address !== "127.0.0.1") {
    return yield* new UiError({ message: "Could not start a local Vite server." });
  }
  // Cookies ignore ports, so simultaneous previews need distinct loopback hosts.
  const url = `http://d7-ui-${address.port}.localhost:${address.port}`;
  const origin = state.value.origin;
  const session = `d7-ui-${address.port}`;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cli = path.join(home, "bin", "d7");
  const label = `${session}-${yield* Clock.currentTimeMillis}`;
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
    return yield* new UiError({
      message: "The installed d7 CLI did not return a pairing credential.",
    });

  yield* Effect.addFinalizer(() =>
    revokePreview(cli, label).pipe(
      Effect.catch(() => Effect.logWarning(`Revoke ${label} in Settings → Sharing & access.`)),
    ),
  );
  const http = yield* HttpClient.HttpClient;
  const response = yield* http
    .pipe(HttpClient.filterStatusOk)
    .execute(
      HttpClientRequest.post(`${origin}/api/auth/browser-session`).pipe(
        HttpClientRequest.bodyJsonUnsafe(pairing.value),
      ),
    );
  cookies = Cookies.toSetCookieHeaders(response.cookies);
  if (!cookies.length) return yield* new UiError({ message: "Could not sign in to Dockyard 7." });

  const browser = browserClient(cli, origin);
  const tab = yield* Effect.acquireRelease(
    browser.pipe(
      Effect.flatMap((client) =>
        client["preview.open"]({
          threadId,
          runtime: "server",
          reveal: true,
          profileId: INCOGNITO_BROWSER_PROFILE_ID,
          url: url + entry,
        }),
      ),
      Effect.timeout("20 seconds"),
      Effect.scoped,
    ),
    ({ tabId }) =>
      browser.pipe(
        Effect.flatMap((client) => client["preview.close"]({ threadId, tabId })),
        Effect.timeout("5 seconds"),
        Effect.scoped,
        Effect.catch(() => Effect.logWarning("Close the preview tab in Dockyard 7.")),
      ),
  );
  yield* Console.log(`Preview ${url} → Dockyard 7 on port ${state.value.port} (tab ${tab.tabId})`);
  yield* Console.log("Choose Annotate preview to send feedback to this thread.");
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
      thread: Flag.String("thread").pipe(
        Flag.optional,
        Flag.withDescription("Dockyard 7 thread ID (defaults to this terminal's thread)."),
      ),
      interactive: Flag.Boolean("interactive").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Allow actions against your live Dockyard 7 server."),
      ),
    }).pipe(
      Command.withHandler(({ interactive, thread }) =>
        previewUi(interactive, Option.getOrUndefined(thread)),
      ),
    ),
    Command.make("build").pipe(Command.withHandler(() => buildUi())),
  ]),
);

if (import.meta.main) {
  Command.run(cli, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide([NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain,
  );
}
