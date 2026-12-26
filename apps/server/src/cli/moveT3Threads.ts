// oxlint-disable effecttsgo/node-builtin-import -- The offline worker splits its reading over plain child processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import type { RowStripe } from "../orchestration-v2/ProjectionStore.ts";
import {
  type FindUnreadableThreads,
  findUnreadableThreads,
  moveT3Threads,
  ThreadMoveError,
} from "../persistence/t3ThreadMove.ts";

const BYTES_PER_CHECKER = 256 * 1024 * 1024;
const MAX_CHECKERS = 8;

type CheckerMessage =
  | { readonly fraction: number }
  | { readonly unreadable: ReadonlyArray<string> };

const checkInChildProcess = (
  path: string,
  stripe: RowStripe,
  onFraction: (fraction: number) => void,
) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<ReadonlyArray<string>>((resolve, reject) => {
        const checker = NodeChildProcess.fork(
          process.argv[1]!,
          ["__check-moved-threads", path, String(stripe.index), String(stripe.count)],
          { signal },
        );
        checker.on("message", (message: CheckerMessage) => {
          if ("unreadable" in message) resolve(message.unreadable);
          else onFraction(message.fraction);
        });
        checker.once("error", reject);
        // Settled already if it sent its result.
        checker.once("exit", (code) => reject(new Error(`Thread check exited with code ${code}`)));
      }),
    catch: (cause) => new ThreadMoveError({ stage: "verify", cause }),
  });

/** Every row is parsed, which keeps one core busy for minutes in a library of several gigabytes. */
const findUnreadableInParallel: FindUnreadableThreads = (path, onFraction) =>
  Effect.suspend(() => {
    const count = Math.min(
      MAX_CHECKERS,
      NodeOS.availableParallelism(),
      Math.ceil(NodeFS.statSync(path).size / BYTES_PER_CHECKER),
    );
    const fractions = Array.from({ length: count }, () => 0);
    return Effect.forEach(
      fractions.keys(),
      (index) =>
        checkInChildProcess(path, { index, count }, (fraction) => {
          fractions[index] = fraction;
          onFraction(fractions.reduce((sum, each) => sum + each, 0) / count);
        }),
      { concurrency: "unbounded" },
    ).pipe(Effect.map((found) => found.flat()));
  });

export async function runMovedThreadCheck(args: string[]) {
  const [path, index, count] = args;
  if (!path || !index || !count) throw new Error("Missing thread check arguments");
  const send = (message: CheckerMessage) => process.send?.(message);
  // Do not outlive the move.
  process.once("disconnect", () => process.exit());
  const unreadable = await Effect.runPromise(
    findUnreadableThreads(path, (fraction) => send({ fraction }), {
      index: Number(index),
      count: Number(count),
    }),
  );
  send({ unreadable });
  process.disconnect?.();
}

export async function runThreadMove(args: string[]) {
  const [source, destination, backupDir] = args;
  if (!source || !destination || !backupDir) throw new Error("Missing thread move paths");
  await Effect.runPromise(
    moveT3Threads(source, destination, backupDir, {
      onProgress: (progress) => process.send?.(progress),
      findUnreadable: findUnreadableInParallel,
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}
