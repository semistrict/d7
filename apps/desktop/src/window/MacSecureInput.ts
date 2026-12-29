import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as HostProcess from "@t3tools/shared/HostProcess";

const CARBON_FRAMEWORK_PATH = "/System/Library/Frameworks/Carbon.framework/Carbon";
const NO_ERR = 0;

export const MAX_SECURE_INPUT_RELEASE_ITERATIONS = 16;

export type KoffiSecureInputModule = Pick<typeof import("koffi"), "load">;

export type KoffiSecureInputImport =
  | KoffiSecureInputModule
  | { readonly default: KoffiSecureInputModule };

export interface MacSecureInputReleaser {
  readonly release: () => Promise<number>;
  readonly warm: () => void;
}

export interface MacSecureInputService {
  /** Drains this process's Carbon Secure Event Input refcount to 0 and returns how many locks were released. */
  readonly release: Effect.Effect<number>;
  /** Best-effort release for synchronous Electron event listeners. */
  readonly releaseBestEffort: () => void;
}

const NOOP_MAC_SECURE_INPUT: MacSecureInputService = {
  release: Effect.succeed(0),
  releaseBestEffort: () => {},
};

function resolveKoffiModule(loaded: KoffiSecureInputImport): KoffiSecureInputModule {
  if ("load" in loaded && typeof loaded.load === "function") {
    return loaded;
  }
  return (loaded as { readonly default: KoffiSecureInputModule }).default;
}

/**
 * Lazily binds Carbon's per-process `DisableSecureEventInput()` via `koffi` and drains it until
 * non-zero (`-50` / `paramErr`). Runs synchronously on the main thread because Carbon is not thread-safe.
 */
export function makeMacSecureInputReleaser(
  loadKoffi: () => Promise<KoffiSecureInputImport>,
  maxIterations = MAX_SECURE_INPUT_RELEASE_ITERATIONS,
): MacSecureInputReleaser {
  let disableFn: (() => number) | null | undefined;
  let loading: Promise<(() => number) | null> | undefined;

  const loadDisableFn = (): Promise<(() => number) | null> => {
    if (disableFn !== undefined) return Promise.resolve(disableFn);
    loading ??= Promise.resolve()
      .then(loadKoffi)
      .then((loaded) => {
        const koffi = resolveKoffiModule(loaded);
        const carbon = koffi.load(CARBON_FRAMEWORK_PATH);
        const fn = carbon.func("DisableSecureEventInput", "int32", []) as () => number;
        disableFn = fn;
        return fn;
      })
      .catch(() => {
        disableFn = null;
        return null;
      });
    return loading;
  };

  const drain = (fn: () => number): number => {
    let released = 0;
    try {
      while (released < maxIterations && fn() === NO_ERR) {
        released += 1;
      }
    } catch {
      return released;
    }
    return released;
  };

  return {
    warm: () => {
      void loadDisableFn();
    },
    release: () => {
      if (disableFn !== undefined) {
        return Promise.resolve(disableFn === null ? 0 : drain(disableFn));
      }
      return loadDisableFn().then((fn) => (fn === null ? 0 : drain(fn)));
    },
  };
}

export function makeMacSecureInputService(input: {
  readonly platform: NodeJS.Platform;
  readonly loadKoffi: () => Promise<KoffiSecureInputImport>;
  readonly maxIterations?: number;
  readonly warmOnInit?: boolean;
}): MacSecureInputService {
  if (input.platform !== "darwin") {
    return NOOP_MAC_SECURE_INPUT;
  }
  const releaser = makeMacSecureInputReleaser(input.loadKoffi, input.maxIterations);
  if (input.warmOnInit) {
    releaser.warm();
  }
  return {
    release: Effect.promise(() => releaser.release()),
    releaseBestEffort: () => {
      void releaser.release();
    },
  };
}

/** Releases leaked macOS Carbon Secure Event Input locks; no-op off darwin. */
export const MacSecureInput = Context.Reference<MacSecureInputService>(
  "@t3tools/desktop/window/MacSecureInput",
  { defaultValue: () => NOOP_MAC_SECURE_INPUT },
);

export const layer = (
  loadKoffi: () => Promise<KoffiSecureInputImport>,
  maxIterations = MAX_SECURE_INPUT_RELEASE_ITERATIONS,
) =>
  Layer.effect(
    MacSecureInput,
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      return makeMacSecureInputService({
        platform,
        loadKoffi,
        maxIterations,
        warmOnInit: true,
      });
    }),
  );

export const layerTest = (service: MacSecureInputService) => Layer.succeed(MacSecureInput, service);
