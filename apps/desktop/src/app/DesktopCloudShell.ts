import type { DesktopCloudShellLegacyStateDb } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  DEFAULT_CLOUD_SHELL_ORIGIN,
  isAllowedCloudShellNavigation,
  isAllowedDesktopBridgeOrigin,
  parseCloudShellOrigin,
  type CloudShellNavigationOptions,
  type DesktopBridgeOriginOptions,
} from "./cloudShellOrigins.ts";

export {
  DEFAULT_CLOUD_SHELL_ORIGIN,
  isAllowedCloudShellNavigation,
  isAllowedDesktopBridgeOrigin,
  parseCloudShellOrigin,
  type CloudShellNavigationOptions,
  type DesktopBridgeOriginOptions,
};

export interface EffectiveCloudShellConfig {
  readonly enabled: boolean;
  readonly cloudOrigin: string;
  readonly activeOrigin: string | null;
}

export function resolveEffectiveCloudShellConfig(input: {
  readonly environment: {
    readonly cloudShellEnabled: boolean;
    readonly cloudShellOrigin: Option.Option<string>;
  };
  readonly settings: {
    readonly cloudShellEnabled: boolean;
    readonly cloudShellOrigin: string | null;
  };
}): EffectiveCloudShellConfig {
  const enabled = input.environment.cloudShellEnabled || input.settings.cloudShellEnabled;
  const envOrigin = Option.getOrUndefined(input.environment.cloudShellOrigin);
  const cloudOrigin =
    parseCloudShellOrigin(envOrigin ?? input.settings.cloudShellOrigin ?? undefined) ??
    DEFAULT_CLOUD_SHELL_ORIGIN;
  return {
    enabled,
    cloudOrigin,
    activeOrigin: enabled ? cloudOrigin : null,
  };
}

/**
 * Read-only `stat` check for a legacy `statev2.sqlite` database in `stateDir`.
 * Never opens, creates, or modifies the SQLite file.
 */
export const detectLegacyStateDatabase = Effect.fn("desktop.cloudShell.detectLegacyStateDatabase")(
  function* (
    stateDir: string,
  ): Effect.fn.Return<DesktopCloudShellLegacyStateDb, never, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(stateDir, "statev2.sqlite");
    const info = yield* fileSystem.stat(dbPath).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") {
      return {
        exists: false,
        path: dbPath,
        sizeBytes: null,
      };
    }
    return {
      exists: true,
      path: dbPath,
      sizeBytes: Number(info.value.size),
    };
  },
);
