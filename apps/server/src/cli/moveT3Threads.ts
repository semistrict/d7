import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { moveT3Threads } from "../persistence/t3ThreadMove.ts";

export async function runThreadMove(args: string[]) {
  const [source, destination, backupDir] = args;
  if (!source || !destination || !backupDir) throw new Error("Missing thread move paths");
  await Effect.runPromise(
    moveT3Threads(source, destination, backupDir, (step) => process.send?.(step)).pipe(
      Effect.provide(NodeServices.layer),
    ),
  );
}
