import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopCloudShellState } from "@t3tools/contracts/ipc";
import * as NetService from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

import * as DesktopHostRunnerManager from "../backend/DesktopHostRunnerManager.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as CloudShellIpc from "../ipc/methods/cloudShell.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import {
  DEFAULT_CLOUD_SHELL_ORIGIN,
  detectLegacyStateDatabase,
  isAllowedCloudShellNavigation,
  isAllowedDesktopBridgeOrigin,
  parseCloudShellOrigin,
} from "./DesktopCloudShell.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

function makeEnvironmentLayer(baseDir: string, env: Readonly<Record<string, string>> = {}) {
  return DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "0.1.18",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          D7_HOME: baseDir,
          ...env,
        }),
      ),
    ),
  );
}

function makeInMemoryElectronWindowLayer(mainWindow: Electron.BrowserWindow) {
  return Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected window create"),
    main: Effect.succeedSome(mainWindow),
    currentMainOrFirst: Effect.succeedSome(mainWindow),
    focusedMainOrFirst: Effect.succeedSome(mainWindow),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll: Effect.void,
    syncAllAppearance: () => Effect.void,
  } satisfies ElectronWindow.ElectronWindow["Service"]);
}

function makeInMemoryDesktopWindowLayer(onReloadForCloudShell: () => void) {
  return Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected createMain"),
    ensureMain: Effect.die("unexpected ensureMain"),
    revealOrCreateMain: Effect.die("unexpected revealOrCreateMain"),
    activate: Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: () => Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    flushMainWindowBounds: Effect.void,
    prepareCaptureReveal: Effect.void,
    activateForCapture: Effect.void,
    dispatchMenuAction: () => Effect.void,
    dispatchSnapShotEvent: () => Effect.void,
    zoomMain: () => Effect.void,
    allowThreadPopout: () => Effect.void,
    revealThreadPopout: () => Effect.void,
    threadPopout: () => Effect.succeedNone,
    isWorkspaceWindow: () => Effect.succeed(false),
    workingThreadPopout: Effect.succeedNone,
    runMainContentsCommand: () => Effect.void,
    reloadForCloudShell: Effect.sync(onReloadForCloudShell),
    syncAppearance: Effect.void,
  } satisfies DesktopWindow.DesktopWindow["Service"]);
}

describe("DesktopCloudShell origin policy", () => {
  it("parses and normalizes Cloud Shell origins", () => {
    assert.equal(parseCloudShellOrigin(), DEFAULT_CLOUD_SHELL_ORIGIN);
    assert.equal(parseCloudShellOrigin(undefined), DEFAULT_CLOUD_SHELL_ORIGIN);
    assert.equal(parseCloudShellOrigin(null), DEFAULT_CLOUD_SHELL_ORIGIN);
    assert.equal(parseCloudShellOrigin("   "), DEFAULT_CLOUD_SHELL_ORIGIN);
    assert.equal(parseCloudShellOrigin("https://d7.semistrict.com/"), "https://d7.semistrict.com");
    assert.equal(
      parseCloudShellOrigin("https://D7.SEMISTRICT.COM:443/threads/1"),
      "https://d7.semistrict.com",
    );
    assert.equal(
      parseCloudShellOrigin("https://staging.d7.semistrict.com:8443/app"),
      "https://staging.d7.semistrict.com:8443",
    );
    assert.equal(parseCloudShellOrigin("http://localhost:5173/"), "http://localhost:5173");
    assert.equal(parseCloudShellOrigin("http://127.0.0.1:8787/foo"), "http://127.0.0.1:8787");

    for (const invalid of [
      "http://d7.semistrict.com",
      "http://localhost.evil.com:3000",
      "https://user:pass@d7.semistrict.com",
      "ftp://d7.semistrict.com",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "not a url",
    ]) {
      assert.isNull(parseCloudShellOrigin(invalid), invalid);
    }
  });

  it("enforces strict origin locking for desktopBridge", () => {
    const prodOptions = {
      isDevelopment: false,
      cloudShellOrigin: DEFAULT_CLOUD_SHELL_ORIGIN,
    };

    for (const allowed of [
      "dockyard7://app/",
      "dockyard7://app/threads/123",
      "https://d7.semistrict.com/",
      "https://d7.semistrict.com/settings?tab=hosts",
      "https://semistrict.d7.semistrict.com/",
      "https://my-org-1.d7.semistrict.com/workstreams",
    ]) {
      assert.isTrue(isAllowedDesktopBridgeOrigin(allowed, prodOptions), allowed);
    }

    assert.isFalse(isAllowedDesktopBridgeOrigin("dockyard7-dev://app/", prodOptions));
    assert.isTrue(
      isAllowedDesktopBridgeOrigin("dockyard7-dev://app/", {
        isDevelopment: true,
        cloudShellOrigin: null,
      }),
    );

    for (const rejected of [
      "https://evil-d7.semistrict.com/",
      "https://a.b.d7.semistrict.com/",
      "https://d7.semistrict.com.evil.com/",
      "http://d7.semistrict.com/",
      "http://semistrict.d7.semistrict.com/",
      "https://d7.semistrict.com:8443/",
      "https://semistrict.d7.semistrict.com:8443/",
      "https://github.com/login/oauth/authorize?client_id=abc",
      "https://github.com/sessions/two-factor",
      "https://gitlab.com/oauth/authorize",
      "https://user:pass@d7.semistrict.com/",
      "dockyard7://other/",
      "data:text/html,<script>alert(1)</script>",
      "about:blank",
      "",
    ]) {
      assert.isFalse(isAllowedDesktopBridgeOrigin(rejected, prodOptions), rejected);
    }

    // Cloud origins are rejected when cloudShellOrigin is null.
    assert.isFalse(
      isAllowedDesktopBridgeOrigin("https://d7.semistrict.com/", {
        isDevelopment: false,
        cloudShellOrigin: null,
      }),
    );

    // IP literals must never match synthetic subdomains.
    assert.isTrue(
      isAllowedDesktopBridgeOrigin("http://127.0.0.1:8787/", {
        isDevelopment: true,
        cloudShellOrigin: "http://127.0.0.1:8787",
      }),
    );
    assert.isFalse(
      isAllowedDesktopBridgeOrigin("http://org.127.0.0.1:8787/", {
        isDevelopment: true,
        cloudShellOrigin: "http://127.0.0.1:8787",
      }),
    );
  });

  it("allows org subdomains and OAuth login paths in Cloud Shell navigation while rejecting external links", () => {
    const options = {
      isDevelopment: false,
      cloudShellOrigin: DEFAULT_CLOUD_SHELL_ORIGIN,
      allowedOAuthHosts: ["git.company.internal"],
    };

    for (const allowed of [
      "https://d7.semistrict.com/",
      "https://semistrict.d7.semistrict.com/threads/1",
      "https://github.com/login",
      "https://github.com/login/oauth/authorize?client_id=123",
      "https://github.com/sessions/two-factor/app",
      "https://github.com/session",
      "https://gitlab.com/oauth/authorize?client_id=123",
      "https://gitlab.com/users/sign_in",
      "https://git.company.internal/oauth/authorize",
      "https://git.company.internal/login",
    ]) {
      assert.isTrue(isAllowedCloudShellNavigation(allowed, options), allowed);
    }

    for (const rejected of [
      "https://github.com/semistrict/d7",
      "https://github.com/login-evil",
      "http://github.com/login",
      "https://gitlab.com/semistrict/d7",
      "https://evil-github.com/login",
      "https://evil-d7.semistrict.com/",
      "https://example.com/",
    ]) {
      assert.isFalse(isAllowedCloudShellNavigation(rejected, options), rejected);
    }
  });
});

describe("DesktopIpc origin locking", () => {
  it.effect(
    "rejects invoke and sync IPC when mainFrame navigates to GitHub OAuth and allows org subdomains",
    () =>
      Effect.gen(function* () {
        const mainFrame = { url: "https://semistrict.d7.semistrict.com/" };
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
                  makeInMemoryElectronWindowLayer({
                    webContents: { id: 7, mainFrame },
                  } as unknown as Electron.BrowserWindow),
                  makeEnvironmentLayer("/tmp/d7-ipc-origin-test"),
                  DesktopAppSettings.layerTest({
                    ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
                    cloudShellEnabled: true,
                    cloudShellOrigin: DEFAULT_CLOUD_SHELL_ORIGIN,
                  }),
                ),
              ),
            ),
          ),
        );

        yield* ipc.handle(
          DesktopIpc.makeIpcMethod({
            channel: "privileged",
            payload: Schema.Void,
            result: Schema.String,
            handler: () => Effect.succeed("top-secret"),
          }),
        );
        yield* ipc.handleSync({
          channel: "privileged-sync",
          handler: () => Effect.succeed("top-secret"),
        });

        const callBoth = (url: string) =>
          Effect.gen(function* () {
            mainFrame.url = url;
            const sender = { sender: { id: 7 }, senderFrame: mainFrame };
            const syncEvent = { ...sender, returnValue: "unset" as unknown };
            sync.get("privileged-sync")!(syncEvent);
            const invokeResult = yield* Effect.promise(() =>
              Promise.resolve(invoke.get("privileged")!(sender, undefined)).catch(() => "rejected"),
            );
            return [invokeResult, syncEvent.returnValue] as const;
          });

        assert.deepEqual(yield* callBoth("https://semistrict.d7.semistrict.com/"), [
          "top-secret",
          "top-secret",
        ]);
        assert.deepEqual(yield* callBoth("https://d7.semistrict.com/threads"), [
          "top-secret",
          "top-secret",
        ]);
        assert.deepEqual(yield* callBoth("https://github.com/login"), ["rejected", undefined]);
        assert.deepEqual(yield* callBoth("https://github.com/login/oauth/authorize"), [
          "rejected",
          undefined,
        ]);
        assert.deepEqual(yield* callBoth("https://evil-d7.semistrict.com/"), [
          "rejected",
          undefined,
        ]);
      }),
  );
});

describe("detectLegacyStateDatabase", () => {
  it.effect("reports missing and present statev2.sqlite without modifying or creating it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "d7-cloud-shell-legacy-" });
      const expectedPath = path.join(stateDir, "statev2.sqlite");

      const missing = yield* detectLegacyStateDatabase(stateDir);
      assert.deepEqual(missing, {
        exists: false,
        path: expectedPath,
        sizeBytes: null,
      });
      assert.isFalse(yield* fs.exists(expectedPath));

      const payload = "SQLite format 3\0test-fixture-bytes";
      yield* fs.writeFileString(expectedPath, payload);

      const present = yield* detectLegacyStateDatabase(stateDir);
      assert.deepEqual(present, {
        exists: true,
        path: expectedPath,
        sizeBytes: Buffer.byteLength(payload),
      });
      assert.equal(yield* fs.readFileString(expectedPath), payload);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("DesktopHostRunnerManager", () => {
  const makeTestLayer = (input: {
    readonly baseDir: string;
    readonly spawnProcess: DesktopHostRunnerManager.SpawnHostRunnerProcess;
    readonly cloudShellEnabled?: boolean;
  }) => {
    const envLayer = makeEnvironmentLayer(input.baseDir);
    const settingsLayer = DesktopAppSettings.layerTest({
      ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
      cloudShellEnabled: input.cloudShellEnabled ?? true,
      cloudShellOrigin: DEFAULT_CLOUD_SHELL_ORIGIN,
    });

    return DesktopHostRunnerManager.layerWithSpawner(input.spawnProcess).pipe(
      Layer.provideMerge(envLayer),
      Layer.provideMerge(settingsLayer),
      Layer.provideMerge(NetService.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(NodeCrypto.layer),
    );
  };

  it.effect(
    "transitions through stopped -> starting -> running -> error -> running -> stopped cleanly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "d7-host-runner-test-" });
        const launches: DesktopHostRunnerManager.HostRunnerLaunchSpec[] = [];
        const exits: Deferred.Deferred<DesktopHostRunnerManager.HostRunnerProcessExit>[] = [];
        const stopCount = yield* Ref.make(0);
        let shouldFailSpawn = false;

        const spawnProcess: DesktopHostRunnerManager.SpawnHostRunnerProcess = (spec) =>
          Effect.gen(function* () {
            launches.push(spec);
            if (shouldFailSpawn) {
              return yield* new DesktopHostRunnerManager.DesktopHostRunnerSpawnError({
                hostId: spec.hostId,
                reason: "spawn failed",
              });
            }
            const exitDeferred =
              yield* Deferred.make<DesktopHostRunnerManager.HostRunnerProcessExit>();
            exits.push(exitDeferred);
            return {
              exit: Deferred.await(exitDeferred),
              stop: Ref.update(stopCount, (count) => count + 1).pipe(
                Effect.andThen(Deferred.succeed(exitDeferred, { code: 0 })),
                Effect.asVoid,
              ),
            };
          });

        yield* Effect.gen(function* () {
          const manager = yield* DesktopHostRunnerManager.DesktopHostRunnerManager;
          const observedStatuses: string[] = [];
          yield* manager.subscribeStateChanges((state) =>
            Effect.sync(() => {
              observedStatuses.push(state.runner.status);
            }),
          );

          const initial = yield* manager.getState;
          assert.isTrue(initial.enabled);
          assert.equal(initial.cloudOrigin, DEFAULT_CLOUD_SHELL_ORIGIN);
          assert.deepEqual(initial.runner, {
            status: "stopped",
            hostId: null,
            loopbackUrl: null,
            loopbackToken: null,
            error: null,
          });
          assert.isFalse(initial.legacyStateDb.exists);

          // 1. Configure and start -> starting -> running
          const running = yield* manager.configure({
            hostId: "host_macbook",
            token: "host-secret-token-1",
            workspaces: ["/Users/alice/repo"],
          });
          assert.equal(running.runner.status, "running");
          assert.equal(running.runner.hostId, "host_macbook");
          assert.isNotNull(running.runner.loopbackUrl);
          assert.isTrue(running.runner.loopbackUrl!.startsWith("http://127.0.0.1:"));
          assert.isNotNull(running.runner.loopbackToken);
          assert.equal(running.runner.loopbackToken!.length, 64);
          assert.isNull(running.runner.error);
          assert.deepEqual(observedStatuses, ["starting", "running"]);
          assert.equal(launches.length, 1);
          assert.equal(launches[0]!.token, "host-secret-token-1");

          // 2. Unexpected non-zero exit -> error (clears loopback credentials)
          yield* Deferred.succeed(exits[0]!, { code: 1 });
          yield* Effect.yieldNow;
          const afterCrash = yield* manager.getRunnerState;
          assert.equal(afterCrash.status, "error");
          assert.equal(afterCrash.hostId, "host_macbook");
          assert.isNull(afterCrash.loopbackUrl);
          assert.isNull(afterCrash.loopbackToken);
          assert.include(afterCrash.error ?? "", "exited with code 1");

          // 3. Reconfigure -> restarts with fresh loopback token
          const restarted = yield* manager.configure({
            hostId: "host_macbook",
            token: "host-secret-token-2",
            workspaces: ["/Users/alice/repo", "/Users/alice/other"],
          });
          assert.equal(restarted.runner.status, "running");
          assert.notEqual(restarted.runner.loopbackToken, running.runner.loopbackToken);

          // 4. Stop -> stops active process and transitions to stopped
          yield* manager.stop;
          assert.equal(yield* Ref.get(stopCount), 1);
          const stopped = yield* manager.getRunnerState;
          assert.deepEqual(stopped, {
            status: "stopped",
            hostId: "host_macbook",
            loopbackUrl: null,
            loopbackToken: null,
            error: null,
          });

          // 5. Spawn error -> transitions starting -> error
          shouldFailSpawn = true;
          const failed = yield* manager.configure({
            hostId: "host_macbook",
            token: "host-secret-token-3",
            workspaces: [],
          });
          assert.equal(failed.runner.status, "error");
          assert.equal(failed.runner.error, "spawn failed");
          assert.isNull(failed.runner.loopbackUrl);
          assert.isNull(failed.runner.loopbackToken);
        }).pipe(Effect.provide(makeTestLayer({ baseDir, spawnProcess })));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "gates onStateChange forwarding on allowed origins and reloads window via setCloudShellEnabled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "d7-cloud-shell-ipc-" });
        const mainFrame = { url: "https://semistrict.d7.semistrict.com/" };
        const sentEvents: Array<{
          readonly channel: string;
          readonly state: DesktopCloudShellState;
        }> = [];
        let reloadCount = 0;

        const spawnProcess: DesktopHostRunnerManager.SpawnHostRunnerProcess = () =>
          Effect.gen(function* () {
            const exitDeferred =
              yield* Deferred.make<DesktopHostRunnerManager.HostRunnerProcessExit>();
            return {
              exit: Deferred.await(exitDeferred),
              stop: Deferred.succeed(exitDeferred, { code: 0 }).pipe(Effect.asVoid),
            };
          });

        const baseLayer = makeTestLayer({
          baseDir,
          spawnProcess,
          cloudShellEnabled: false,
        });

        yield* Effect.gen(function* () {
          yield* CloudShellIpc.installCloudShellEventForwarding();

          const enabledState = yield* CloudShellIpc.setCloudShellEnabled.handler({
            enabled: true,
            origin: "https://d7.semistrict.com/",
          });
          assert.equal(reloadCount, 1);
          assert.equal((enabledState as DesktopCloudShellState).enabled, true);
          assert.equal(
            (enabledState as DesktopCloudShellState).cloudOrigin,
            DEFAULT_CLOUD_SHELL_ORIGIN,
          );
          assert.isAtLeast(sentEvents.length, 1);
          assert.equal(sentEvents.at(-1)?.channel, IpcChannels.CLOUD_SHELL_STATE_CHANGE_CHANNEL);

          // Navigate mainFrame to GitHub OAuth: state updates containing loopbackToken must NOT be pushed.
          const countBeforeOAuth = sentEvents.length;
          mainFrame.url = "https://github.com/login/oauth/authorize";
          yield* CloudShellIpc.configureHostRunner.handler({
            hostId: "host_1",
            token: "secret",
            workspaces: ["/tmp/work"],
          });
          assert.equal(sentEvents.length, countBeforeOAuth);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              baseLayer,
              makeInMemoryElectronWindowLayer({
                isDestroyed: () => false,
                webContents: {
                  id: 1,
                  mainFrame,
                  send: (channel: string, state: DesktopCloudShellState) => {
                    sentEvents.push({ channel, state });
                  },
                },
              } as unknown as Electron.BrowserWindow),
              makeInMemoryDesktopWindowLayer(() => {
                reloadCount += 1;
              }),
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
