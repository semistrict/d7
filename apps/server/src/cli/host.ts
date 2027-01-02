// oxlint-disable effecttsgo/node-builtin-import -- Host Runner CLI starts the standalone local daemon and auto-migrates local SQLite state.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import type { HostId, HostWorkspaceRoot } from "@t3tools/contracts/hostRunner";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { HostRunner, startHostRunnerTunnel } from "../hostRunner/HostRunner.ts";
import { StateMigrator } from "../hostRunner/StateMigrator.ts";

class HostMigrateError extends Schema.TaggedError<HostMigrateError>()("HostMigrateError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

function buildWorkspaceRoots(paths: ReadonlyArray<string>): ReadonlyArray<HostWorkspaceRoot> {
  return paths.map((rawPath, index) => {
    const resolved = NodePath.resolve(rawPath);
    const label = NodePath.basename(resolved) || resolved;
    return {
      id: `ws_${index + 1}`,
      label,
      path: resolved,
    };
  });
}

function waitForShutdownSignal(): Promise<NodeJS.Signals> {
  return new Promise((resolve) => {
    const onSigint = () => cleanup("SIGINT");
    const onSigterm = () => cleanup("SIGTERM");
    const cleanup = (signal: NodeJS.Signals) => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      resolve(signal);
    };
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
  });
}

function parseLoopbackPort(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return undefined;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : undefined;
  } catch {
    return undefined;
  }
}

const HostStartEnvConfig = Config.all({
  token: Config.Redacted("D7_HOST_TOKEN").pipe(Config.option),
  loopbackUrl: Config.String("D7_HOST_LOOPBACK_URL").pipe(Config.option),
  loopbackToken: Config.Redacted("D7_HOST_LOOPBACK_TOKEN").pipe(Config.option),
  legacyStateDb: Config.String("D7_LEGACY_STATE_DB").pipe(Config.option),
});

function resolveLegacyStateDbPath(explicitPath: string | undefined): string | undefined {
  const candidates = [
    explicitPath?.trim(),
    NodePath.join(NodeOS.homedir(), ".d7", "userdata", "statev2.sqlite"),
  ].filter((value): value is string => Boolean(value && value.length > 0));
  for (const candidate of candidates) {
    try {
      if (NodeFS.statSync(candidate).isFile()) return candidate;
    } catch {
      // Ignore missing candidates.
    }
  }
  return undefined;
}

const hostStartCommand = Command.make("start", {
  cloud: Flag.String("cloud").pipe(
    Flag.withDescription("Dockyard Cloud origin URL (e.g. https://d7.semistrict.com)."),
  ),
  hostId: Flag.String("host-id").pipe(Flag.withDescription("Enrolled Host Runner identifier.")),
  token: Flag.String("token").pipe(
    Flag.withDescription(
      "Host Runner bearer token issued by Cloud host enrollment (or set D7_HOST_TOKEN).",
    ),
    Flag.optional,
  ),
  workspace: Flag.String("workspace").pipe(
    Flag.withDescription(
      "Local workspace root directory to expose (repeatable; defaults to home directory).",
    ),
    Flag.atLeast(0),
  ),
  label: Flag.String("label").pipe(
    Flag.withDescription("Optional display label for this host (defaults to hostname)."),
    Flag.optional,
  ),
  loopback: Flag.Boolean("loopback").pipe(
    Flag.withDescription("Expose a local 127.0.0.1 loopback RPC server for same-machine shells."),
    Flag.withDefault(true),
  ),
}).pipe(
  Command.withDescription("Start the local Host Runner daemon and connect it to Dockyard Cloud."),
  Command.withHandler(
    Effect.fn("cli.host.start")(function* (flags) {
      const envConfig = yield* Effect.orElseSucceed(HostStartEnvConfig, () => ({
        token: Option.none<Redacted.Redacted<string>>(),
        loopbackUrl: Option.none<string>(),
        loopbackToken: Option.none<Redacted.Redacted<string>>(),
        legacyStateDb: Option.none<string>(),
      }));
      const token = Option.getOrElse(
        Option.orElse(flags.token, () => Option.map(envConfig.token, Redacted.value)),
        () => "",
      ).trim();
      if (!token) {
        return yield* new HostMigrateError({
          detail: "Missing --token flag or D7_HOST_TOKEN env variable.",
        });
      }
      const workspaces = buildWorkspaceRoots(
        flags.workspace.length > 0 ? flags.workspace : [NodeOS.homedir()],
      );
      const defaultLabel = NodeOS.hostname() || flags.hostId;
      const label = Option.getOrElse(flags.label, () => defaultLabel);
      const loopbackPort = parseLoopbackPort(Option.getOrUndefined(envConfig.loopbackUrl));
      const loopbackToken =
        Option.getOrUndefined(Option.map(envConfig.loopbackToken, Redacted.value))?.trim() ||
        undefined;
      const legacyStateDbPath = resolveLegacyStateDbPath(
        Option.getOrUndefined(envConfig.legacyStateDb),
      );
      const runner = new HostRunner({
        hostId: flags.hostId as HostId,
        label,
        workspaces,
        enableLoopback: flags.loopback,
        ...(loopbackPort !== undefined ? { loopbackPort } : {}),
        ...(loopbackToken !== undefined ? { loopbackToken } : {}),
        ...(legacyStateDbPath
          ? {
              autoMigration: {
                dbPath: legacyStateDbPath,
                cloudOrigin: flags.cloud,
                token,
                compactOldSteps: true,
              },
            }
          : {}),
      });

      yield* Effect.promise(() => runner.start());
      const creds = runner.loopbackCredentials();
      yield* Console.log(
        `Host Runner "${flags.hostId}" started with ${workspaces.length} workspace(s) -> ${flags.cloud}`,
      );
      if (creds) {
        yield* Console.log(`Loopback RPC listening on ${creds.url}`);
      }

      const tunnel = startHostRunnerTunnel({
        cloudOrigin: flags.cloud,
        hostId: flags.hostId,
        token,
        runner,
      });

      yield* Effect.promise(async () => {
        try {
          await waitForShutdownSignal();
        } finally {
          await tunnel.stop();
          await runner.stop();
        }
      });
    }),
  ),
);

const hostMigrateCommand = Command.make("migrate", {
  db: Flag.String("db").pipe(
    Flag.withDescription("Path to local statev2.sqlite (opened strictly read-only)."),
  ),
  cloud: Flag.String("cloud").pipe(
    Flag.withDescription("Dockyard Cloud origin URL (e.g. https://app.dockyard7.com)."),
  ),
  hostId: Flag.String("host-id").pipe(
    Flag.withDescription("Host Runner identifier associated with the migrated threads."),
  ),
  token: Flag.String("token").pipe(
    Flag.withDescription("Host Runner token for `Authorization: D7-Host <token>`."),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Build bundles and compute sizes/digests without uploading."),
    Flag.withDefault(false),
  ),
  compactOldSteps: Flag.Boolean("compact-old-steps").pipe(
    Flag.withDescription(
      "Compact oversized tool outputs (> 4 KiB) in idle/archived threads older than 30 days.",
    ),
    Flag.withDefault(false),
  ),
  concurrency: Flag.Int("concurrency").pipe(
    Flag.withSchema(PositiveInt),
    Flag.withDescription("Maximum concurrent thread bundle uploads."),
    Flag.withDefault(4),
  ),
  progressFile: Flag.String("progress-file").pipe(
    Flag.withDescription(
      "Resumable checkpoint file path (defaults to `<db>.d7-migration-progress.json`).",
    ),
    Flag.optional,
  ),
  verify: Flag.Boolean("verify").pipe(
    Flag.withDescription("Verify every migrated thread digest against Cloud after upload."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Migrate local statev2.sqlite projects and threads into Dockyard Cloud (read-only, resumable).",
  ),
  Command.withHandler(
    Effect.fn("cli.host.migrate")(function* (flags) {
      const dbPath = NodePath.resolve(flags.db);
      const progressFilePath = Option.getOrElse(
        flags.progressFile,
        () => `${dbPath}.d7-migration-progress.json`,
      );
      const migrator = new StateMigrator();

      const inspection = yield* Effect.promise(() => migrator.inspect(dbPath));
      yield* Console.log(
        `Inspecting ${dbPath}: ${inspection.projectCount} projects, ${inspection.threadCount} threads (${inspection.activeThreadCount} active), ${inspection.messageCount} messages, ${inspection.turnItemCount} turn items (${inspection.dbSizeBytes} bytes).`,
      );

      const shellResult = yield* Effect.promise(() =>
        migrator.migrateShell({
          dbPath,
          cloudOrigin: flags.cloud,
          hostId: flags.hostId as HostId,
          token: flags.token,
          dryRun: flags.dryRun,
        }),
      );
      yield* Console.log(
        `Shell migration${flags.dryRun ? " (dry-run)" : ""}: ${shellResult.importedProjects} projects, ${shellResult.importedThreads} thread headers across ${shellResult.batches} batch(es).`,
      );

      const threadResult = yield* Effect.promise(() =>
        migrator.migrateThreads({
          dbPath,
          cloudOrigin: flags.cloud,
          hostId: flags.hostId as HostId,
          token: flags.token,
          progressFilePath,
          concurrency: flags.concurrency,
          compactOldSteps: flags.compactOldSteps,
          dryRun: flags.dryRun,
        }),
      );
      yield* Console.log(
        `Thread migration${flags.dryRun ? " (dry-run)" : ""}: total=${threadResult.total}, uploaded=${threadResult.uploaded}, skipped=${threadResult.skipped}, failed=${threadResult.failed.length}, rawBytes=${threadResult.totalRawBytes}, gzipBytes=${threadResult.totalCompressedBytes}.`,
      );

      if (threadResult.failed.length > 0) {
        for (const item of threadResult.failed) {
          yield* Console.error(`Failed thread ${item.threadId}: ${item.error}`);
        }
        return yield* new HostMigrateError({
          detail: `${threadResult.failed.length} thread(s) failed to migrate.`,
        });
      }

      if (flags.verify && !flags.dryRun) {
        const verifyResult = yield* Effect.promise(() =>
          migrator.verify({
            dbPath,
            cloudOrigin: flags.cloud,
            hostId: flags.hostId as HostId,
            token: flags.token,
            progressFilePath,
            concurrency: flags.concurrency,
            compactOldSteps: flags.compactOldSteps,
          }),
        );
        yield* Console.log(
          `Verification: total=${verifyResult.total}, matched=${verifyResult.matched}, mismatched=${verifyResult.mismatched}, missing=${verifyResult.missing}.`,
        );
        if (verifyResult.mismatched > 0 || verifyResult.missing > 0) {
          return yield* new HostMigrateError({
            detail: `Verification failed: ${verifyResult.mismatched} mismatched, ${verifyResult.missing} missing.`,
          });
        }
      }
    }),
  ),
);

export const hostCommand = Command.make("host").pipe(
  Command.withDescription("Run the local Host Runner daemon or migrate local state to Cloud."),
  Command.withSubcommands([hostStartCommand, hostMigrateCommand]),
);
