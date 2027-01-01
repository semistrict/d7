import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

const runCli = (args: ReadonlyArray<string>) => runCliWith(args, { version: "0.0.0" });

it.effect("lists empty environments cleanly when not signed into Dockyard 7", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-environment-cli-" });

      yield* runCli(["environment", "list", "--base-dir", baseDir]);
      const output = (yield* TestConsole.logLines)
        .filter((line): line is string => typeof line === "string")
        .join("\n");
      expect(output).toContain("No other Dockyard 7 environments found.");

      yield* runCli(["environment", "list", "--json", "--base-dir", baseDir]);
      const jsonLine = (yield* TestConsole.logLines)
        .filter((line): line is string => typeof line === "string")
        .at(-1);
      expect(JSON.parse(jsonLine ?? "")).toEqual([]);
    }),
  ).pipe(Effect.provide(layerCliRuntime)),
);
