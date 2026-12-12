import type { DockyardLinkAction, DockyardLinkState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { fetch } from "undici";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { forkParkedFiber } from "../serverActivation.ts";

export const origin = "https://d7.semistrict.com";
const secretName = "d7-machine";
class LinkFailure extends Schema.TaggedError<LinkFailure>()("DockyardLinkFailure", {
  cause: Schema.Defect(),
}) {}
export class DockyardLink extends Context.Service<
  DockyardLink,
  {
    command: (action: DockyardLinkAction) => Effect.Effect<DockyardLinkState, LinkFailure>;
  }
>()("t3/cloud/DockyardLink") {}

export const makeLink = Effect.fn("DockyardLink.make")(function* (
  serve: (key: string) => Effect.Effect<void>,
) {
  const environment = yield* ServerEnvironment;
  const secrets = yield* ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  let active: Fiber.Fiber<void> | undefined;
  let key: string | undefined;
  let pending: { key: string; code: string; token: string; expires: number } | undefined;
  const start = Effect.fn("DockyardLink.start")(function* (next: string) {
    key = next;
    pending = undefined;
    active = yield* forkParkedFiber(serve(next)).pipe(Effect.provideService(Scope.Scope, scope));
  });
  const saved = yield* secrets.get(secretName).pipe(Effect.orElseSucceed(() => null));
  if (saved?._tag === "Some") yield* start(Buffer.from(saved.value).toString("base64url"));
  const remote = Effect.fn("DockyardLink.remote")(function* (
    secret: string,
    method: "GET" | "POST" | "DELETE",
  ) {
    const host = yield* environment.getDescriptor;
    const url = new URL("/_d7/host", origin);
    url.searchParams.set("id", host.environmentId);
    url.searchParams.set("label", host.label);
    if (method === "GET") url.searchParams.set("check", "1");
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const res = await fetch(url, {
          method,
          headers: { Authorization: "Bearer " + secret },
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        });
        if (!res.ok) throw new Error("D7 connection failed");
        return (await res.json()) as { linked?: boolean; token?: string; code?: string };
      },
      catch: (cause) => new LinkFailure({ cause }),
    });
  });
  const command = Effect.fn("DockyardLink.command")(function* (
    action: DockyardLinkAction | "poll",
  ): Effect.fn.Return<
    DockyardLinkState,
    LinkFailure | import("../auth/ServerSecretStore.ts").SecretStoreError
  > {
    if (action === "unlink" || (key && !(yield* remote(key, "GET")).linked)) {
      const current = key ?? pending?.key;
      if (action === "unlink" && current) yield* remote(current, "DELETE");
      if (active) yield* Fiber.interrupt(active);
      yield* secrets.remove(secretName);
      key = undefined;
      active = undefined;
      pending = undefined;
      return { status: "idle" };
    }
    if (key) return { status: "linked" };
    const now = yield* Clock.currentTimeMillis;
    if (
      pending &&
      (action === "start" || action === "poll") &&
      (yield* remote(pending.key, "GET")).linked
    ) {
      yield* secrets.set(secretName, Buffer.from(pending.key, "base64url"));
      yield* start(pending.key);
      return { status: "linked" };
    }
    if (pending && action === "poll" && pending.expires <= now) pending = undefined;
    if (action === "start" && !pending) {
      const next = Buffer.from(yield* random.randomBytes(32)).toString("base64url");
      const { token, code } = yield* remote(next, "POST");
      if (!token || !code) return yield* new LinkFailure({ cause: "Invalid D7 response" });
      pending = { key: next, token, code, expires: now + 600000 };
      yield* Effect.forkIn(
        Effect.gen(function* () {
          while (pending?.key === next) {
            yield* Effect.sleep("2 seconds");
            yield* lock.withPermits(1)(
              Effect.suspend(() =>
                pending?.key === next ? command("poll").pipe(Effect.ignore) : Effect.void,
              ),
            );
          }
        }),
        scope,
      );
    }
    return pending
      ? { status: "waiting", code: pending.code, token: pending.token }
      : { status: "idle" };
  });
  return DockyardLink.of({
    command: Effect.fn("DockyardLink.serialized")((action: DockyardLinkAction) =>
      lock
        .withPermits(1)(command(action))
        .pipe(Effect.mapError((cause) => new LinkFailure({ cause }))),
    ),
  });
});
