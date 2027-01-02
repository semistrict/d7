import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopIpc from "./DesktopIpc.ts";

const testEnvironmentLayer = DesktopEnvironment.layer({
  dirname: "/repo/apps/desktop/src",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.1.18",
  appPath: "/repo",
  isPackaged: true,
  resourcesPath: "/missing/resources",
  runningUnderArm64Translation: false,
}).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({}))));

it.effect("answers only the main window's top frame on an allowed origin", () =>
  Effect.gen(function* () {
    const mainFrame = { url: "dockyard7://app/" };
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer({
          removeHandler: (channel) => void invoke.delete(channel),
          handle: (channel, listener) => void invoke.set(channel, listener),
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ElectronWindow.ElectronWindow, {
                main: Effect.succeedSome({
                  webContents: { id: 1, mainFrame },
                } as unknown as Electron.BrowserWindow),
              }),
              testEnvironmentLayer,
              DesktopAppSettings.layerTest(),
            ),
          ),
        ),
      ),
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );
    yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });

    const senders = {
      app: { sender: { id: 1 }, senderFrame: mainFrame },
      appSubframe: { sender: { id: 1 }, senderFrame: { url: "dockyard7://app/" } },
      previewGuest: { sender: { id: 2 }, senderFrame: { url: "https://example.com/" } },
    };
    const results: Record<string, unknown> = {};
    for (const [name, sender] of Object.entries(senders)) {
      const event = { ...sender, returnValue: "unset" as unknown };
      sync.get("token-sync")!(event);
      results[name] = [
        yield* Effect.promise(() =>
          Promise.resolve(invoke.get("token")!(sender, undefined)).catch(() => "rejected"),
        ),
        event.returnValue,
      ];
    }
    assert.deepEqual(results, {
      app: ["secret", "secret"],
      appSubframe: ["rejected", undefined],
      previewGuest: ["rejected", undefined],
    });

    // Rejects even the main window's top frame when navigated to an untrusted origin.
    mainFrame.url = "https://github.com/login";
    const untrustedEvent = {
      sender: { id: 1 },
      senderFrame: mainFrame,
      returnValue: "unset" as unknown,
    };
    sync.get("token-sync")!(untrustedEvent);
    const untrustedInvoke = yield* Effect.promise(() =>
      Promise.resolve(
        invoke.get("token")!({ sender: { id: 1 }, senderFrame: mainFrame }, undefined),
      ).catch(() => "rejected"),
    );
    assert.deepEqual([untrustedInvoke, untrustedEvent.returnValue], ["rejected", undefined]);
  }),
);
