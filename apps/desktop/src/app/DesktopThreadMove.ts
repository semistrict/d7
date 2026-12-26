// oxlint-disable effecttsgo/node-builtin-import -- The desktop probes local SQLite read-only and runs the offline worker in the bundled Node runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import { MINI_ORB_THREAD_ID } from "@t3tools/contracts/realtimeVoice";
import type { ThreadMoveProgress } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

class DesktopThreadMoveError extends Schema.TaggedError<DesktopThreadMoveError>()(
  "DesktopThreadMoveError",
  {
    stage: Schema.Literals(["inspect", "move"]),
    cause: Schema.Defect(),
  },
) {}

export const offerThreadMove = Effect.fn("desktop.offerThreadMove")(
  function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const source = environment.threadImportDirectory;
    if (!source) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const database = path.join(source, "statev2.sqlite");
    const dismissed = path.join(environment.stateDir, "dismissed-t3-import");
    if (!(yield* fs.exists(database)) || (yield* fs.exists(dismissed))) return;
    const hasThreads = yield* Effect.try({
      try: () => {
        using db = new NodeSqlite.DatabaseSync(database, { readOnly: true });
        return Boolean(
          db
            .prepare(
              "SELECT 1 FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND thread_id <> ? LIMIT 1",
            )
            .get(MINI_ORB_THREAD_ID),
        );
      },
      catch: (cause) => new DesktopThreadMoveError({ stage: "inspect", cause }),
    });
    if (!hasThreads) return;
    const dialog = yield* ElectronDialog.ElectronDialog;
    const result = yield* dialog.showMessageBox({
      type: "question",
      message: m(msg("Move your T3 Code threads to Dockyard 7?")),
      detail: m(
        msg`Quit T3 Code first. Dockyard 7 will back up your data and import all local threads, including archived ones. It will remove them from T3 Code only after verifying the import.\n\n${{ source }}`,
      ),
      buttons: [m(msg("Move threads")), m(msg("Not now"))],
      defaultId: 1,
      cancelId: 1,
      checkboxLabel: m(msg("Don’t ask again")),
    });
    if (result.response !== 0) {
      if (result.checkboxChecked) yield* fs.writeFileString(dismissed, "");
      return;
    }
    const backups = path.join(environment.stateDir, "thread-backups");
    yield* fs.makeDirectory(backups, { recursive: true, mode: 0o700 });
    const backup = path.join(backups, yield* (yield* SecureRandom.SecureRandom).uuidV4());
    const messages = {
      backup: m(msg("Backing up local data…")),
      import: m(msg("Moving T3 Code threads…")),
      verify: m(msg("Verifying imported threads…")),
      remove: m(msg("Removing verified threads from T3 Code…")),
    };
    let status: DesktopWindow.SplashStatus = { message: messages.backup, fraction: 0 };
    yield* (yield* DesktopWindow.DesktopWindow).showConnectingSplash(() => status);
    const moved = yield* Effect.tryPromise({
      try: (signal) =>
        new Promise<void>((resolve, reject) => {
          const worker = NodeChildProcess.fork(
            environment.backendEntryPath,
            ["__move-t3-threads", source, environment.stateDir, backup],
            {
              execPath: process.execPath,
              execArgv: [],
              env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
              stdio: ["ignore", "ignore", "inherit", "ipc"],
              signal,
            },
          );
          worker.on("message", (progress: ThreadMoveProgress) => {
            status = { message: messages[progress.step], fraction: progress.fraction };
          });
          worker.once("error", reject);
          worker.once("exit", (code) => {
            if (code === 0) resolve();
            else reject(new Error(`Thread move exited with code ${code}`));
          });
        }),
      catch: (cause) => new DesktopThreadMoveError({ stage: "move", cause }),
    }).pipe(
      Effect.tapError((error) => Effect.logWarning("Thread move failed", error)),
      Effect.isSuccess,
    );
    status = { message: environment.displayName };
    yield* dialog.showMessageBox({
      type: moved ? "info" : "warning",
      message: moved
        ? m(msg("Threads moved to Dockyard 7"))
        : m(msg("Couldn’t finish moving threads")),
      detail: moved
        ? m(msg`Your backups are in ${{ backup }}.`)
        : m(
            msg`Make sure T3 Code is closed and you have enough disk space. Check both apps for copies before trying again.\n\n${{ backup }}`,
          ),
    });
  },
  Effect.catchCause((cause) => Effect.logWarning("Could not offer T3 Code import", cause)),
);
