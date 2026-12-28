import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import {
  MAX_SECURE_INPUT_RELEASE_ITERATIONS,
  makeMacSecureInputReleaser,
  makeMacSecureInputService,
  type KoffiSecureInputModule,
} from "./MacSecureInput.ts";

describe("MacSecureInput", () => {
  it("drains DisableSecureEventInput until Carbon returns non-zero (-50) and caches the binding", async () => {
    const responses = [0, 0, -50, -50];
    const disableFn = vi.fn(() => responses.shift() ?? -50);
    const func = vi.fn(() => disableFn);
    const load = vi.fn(() => ({ func }));
    const loadKoffi = vi.fn(async () => ({ load }) as unknown as KoffiSecureInputModule);

    const releaser = makeMacSecureInputReleaser(loadKoffi);

    assert.strictEqual(await releaser.release(), 2);
    assert.strictEqual(await releaser.release(), 0);
    assert.strictEqual(loadKoffi.mock.calls.length, 1);
    assert.deepEqual(load.mock.calls, [["/System/Library/Frameworks/Carbon.framework/Carbon"]]);
    assert.deepEqual(func.mock.calls, [["DisableSecureEventInput", "int32", []]]);
    assert.strictEqual(disableFn.mock.calls.length, 4);
  });

  it("bounds draining to maxIterations even if DisableSecureEventInput keeps returning 0", async () => {
    const disableFn = vi.fn(() => 0);
    const loadKoffi = vi.fn(
      async () =>
        ({
          default: {
            load: () => ({ func: () => disableFn }),
          },
        }) as unknown as { readonly default: KoffiSecureInputModule },
    );

    const releaser = makeMacSecureInputReleaser(loadKoffi);

    assert.strictEqual(await releaser.release(), MAX_SECURE_INPUT_RELEASE_ITERATIONS);
    assert.strictEqual(disableFn.mock.calls.length, MAX_SECURE_INPUT_RELEASE_ITERATIONS);
  });

  it("tolerates koffi load, symbol bind, and invocation errors without throwing", async () => {
    const rejectingLoader = makeMacSecureInputReleaser(() =>
      Promise.reject(new Error("koffi missing")),
    );
    assert.strictEqual(await rejectingLoader.release(), 0);
    assert.strictEqual(await rejectingLoader.release(), 0);

    const throwingLoad = makeMacSecureInputReleaser(
      async () =>
        ({
          load: () => {
            throw new Error("Carbon unavailable");
          },
        }) as unknown as KoffiSecureInputModule,
    );
    assert.strictEqual(await throwingLoad.release(), 0);

    let call = 0;
    const throwingInvoke = makeMacSecureInputReleaser(
      async () =>
        ({
          load: () => ({
            func: () => () => {
              call += 1;
              if (call === 1) return 0;
              throw new Error("ffi failure");
            },
          }),
        }) as unknown as KoffiSecureInputModule,
    );
    assert.strictEqual(await throwingInvoke.release(), 1);
  });

  it.effect("is a no-op off darwin and never loads koffi", () =>
    Effect.gen(function* () {
      const loadKoffi = vi.fn(
        async () =>
          ({
            load: () => ({ func: () => () => 0 }),
          }) as unknown as KoffiSecureInputModule,
      );

      for (const platform of ["linux", "win32"] as const) {
        const service = makeMacSecureInputService({
          platform,
          loadKoffi,
          warmOnInit: true,
        });
        assert.strictEqual(yield* service.release, 0);
        service.releaseBestEffort();
      }

      assert.strictEqual(loadKoffi.mock.calls.length, 0);
    }),
  );
});
