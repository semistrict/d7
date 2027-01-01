import {
  DesktopCloudShellConfigureHostRunnerInputSchema,
  DesktopCloudShellSetEnabledInputSchema,
  DesktopCloudShellStateSchema,
} from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  isAllowedDesktopBridgeOrigin,
  parseCloudShellOrigin,
  resolveEffectiveCloudShellConfig,
} from "../../app/DesktopCloudShell.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopHostRunnerManager from "../../backend/DesktopHostRunnerManager.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class InvalidCloudShellOriginError extends Schema.TaggedError<InvalidCloudShellOriginError>()(
  "InvalidCloudShellOriginError",
  {
    origin: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid Cloud Shell origin: ${this.origin}`;
  }
}

const CloudShellOriginPolicySchema = Schema.Struct({
  isDevelopment: Schema.Boolean,
  cloudShellOrigin: Schema.NullOr(Schema.String),
});

export const getCloudShellOriginPolicy = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.CLOUD_SHELL_GET_ORIGIN_POLICY_CHANNEL,
  trace: false,
  result: CloudShellOriginPolicySchema,
  handler: Effect.fn("desktop.ipc.cloudShell.getOriginPolicy")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const settings = yield* appSettings.get;
    const cloudShell = resolveEffectiveCloudShellConfig({ environment, settings });
    return {
      isDevelopment: environment.isDevelopment,
      cloudShellOrigin: cloudShell.activeOrigin,
    };
  }),
});

export const getCloudShellState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_SHELL_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopCloudShellStateSchema,
  handler: Effect.fn("desktop.ipc.cloudShell.getState")(function* () {
    const hostRunnerManager = yield* DesktopHostRunnerManager.DesktopHostRunnerManager;
    return yield* hostRunnerManager.getState;
  }),
});

export const setCloudShellEnabled = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_SHELL_SET_ENABLED_CHANNEL,
  payload: DesktopCloudShellSetEnabledInputSchema,
  result: DesktopCloudShellStateSchema,
  handler: Effect.fn("desktop.ipc.cloudShell.setEnabled")(function* (input) {
    let normalizedOrigin: string | null | undefined = input.origin;
    if (typeof input.origin === "string" && input.origin.trim() !== "") {
      const parsed = parseCloudShellOrigin(input.origin);
      if (parsed === null) {
        return yield* new InvalidCloudShellOriginError({ origin: input.origin });
      }
      normalizedOrigin = parsed;
    }

    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const hostRunnerManager = yield* DesktopHostRunnerManager.DesktopHostRunnerManager;
    const desktopWindow = yield* DesktopWindow.DesktopWindow;

    yield* appSettings.setCloudShell({
      enabled: input.enabled,
      origin: normalizedOrigin,
    });

    if (input.enabled) {
      yield* hostRunnerManager.startIfConfigured;
    } else {
      yield* hostRunnerManager.stop;
    }

    yield* desktopWindow.reloadForCloudShell;
    yield* hostRunnerManager.notifyStateChange;
    return yield* hostRunnerManager.getState;
  }),
});

export const configureHostRunner = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_SHELL_CONFIGURE_HOST_RUNNER_CHANNEL,
  payload: DesktopCloudShellConfigureHostRunnerInputSchema,
  result: DesktopCloudShellStateSchema,
  handler: Effect.fn("desktop.ipc.cloudShell.configureHostRunner")(function* (input) {
    const hostRunnerManager = yield* DesktopHostRunnerManager.DesktopHostRunnerManager;
    return yield* hostRunnerManager.configure(input);
  }),
});

export const installCloudShellEventForwarding = Effect.fn(
  "desktop.ipc.cloudShell.installEventForwarding",
)(function* () {
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const hostRunnerManager = yield* DesktopHostRunnerManager.DesktopHostRunnerManager;

  yield* hostRunnerManager.subscribeStateChanges((state) =>
    Effect.gen(function* () {
      const main = yield* electronWindow.main;
      if (Option.isNone(main) || main.value.isDestroyed()) return;
      const frameUrl = main.value.webContents.mainFrame?.url;
      if (typeof frameUrl !== "string") return;
      const settings = yield* appSettings.get;
      const cloudShell = resolveEffectiveCloudShellConfig({ environment, settings });
      // Never emit loopbackToken or runner credentials while the main window is on an OAuth redirect.
      if (
        !isAllowedDesktopBridgeOrigin(frameUrl, {
          isDevelopment: environment.isDevelopment,
          cloudShellOrigin: cloudShell.activeOrigin,
        })
      ) {
        return;
      }
      main.value.webContents.send(IpcChannels.CLOUD_SHELL_STATE_CHANGE_CHANNEL, state);
    }),
  );
});
