import {
  DockyardLinkAccount,
  type DockyardLinkAction,
  type DockyardLinkState,
} from "@t3tools/contracts/environmentHttp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { loadUndici } from "../outboundHttp.ts";
import { forkParkedFiber } from "../serverActivation.ts";

const { fetch } = loadUndici();

const DEFAULT_DOCKYARD_ORIGIN = "https://d7.semistrict.com";

function resolveDockyardOrigin(raw = process.env.T3_DOCKYARD_ORIGIN): string {
  const candidate = raw?.trim().replace(/\/+$/g, "");
  if (!candidate) return DEFAULT_DOCKYARD_ORIGIN;
  try {
    const parsed = new URL(candidate);
    const isAllowed =
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1"));
    return isAllowed ? parsed.origin : DEFAULT_DOCKYARD_ORIGIN;
  } catch {
    return DEFAULT_DOCKYARD_ORIGIN;
  }
}

export const origin = resolveDockyardOrigin();
const secretName = "d7-machine";
const decodeAccount = Schema.decodeUnknownOption(DockyardLinkAccount);

export function hotbedControllerForDockyardOrigin(dockyardOrigin: string): string | undefined {
  try {
    const parsed = new URL(dockyardOrigin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    const match = /^(?:[^.]+\.)?d7\.([^.].*)$/i.exec(parsed.hostname);
    const suffix = match?.[1];
    if (!suffix || suffix.endsWith(".")) return undefined;
    const hotbed = new URL(parsed.origin);
    hotbed.hostname = `hotbed.${suffix}`;
    return hotbed.origin;
  } catch {
    return undefined;
  }
}

export const makeCredentialsResolver = Effect.gen(function* () {
  const link = yield* Effect.serviceOption(DockyardLink);
  const secrets = yield* Effect.serviceOption(ServerSecretStore);
  const environment = yield* Effect.serviceOption(ServerEnvironment);
  return Effect.fn("DockyardLink.resolveCredentials")(
    function* (): Effect.fn.Return<DockyardMachineCredentials | null> {
      if (Option.isSome(link)) {
        return yield* link.value.credentials;
      }
      if (Option.isNone(secrets) || Option.isNone(environment)) return null;
      const saved = yield* secrets.value
        .get(secretName)
        .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
      if (Option.isNone(saved) || saved.value.byteLength !== 32) return null;
      const environmentId = yield* environment.value.getEnvironmentId;
      return {
        origin,
        key: Buffer.from(saved.value).toString("base64url"),
        environmentId,
      };
    },
  );
});

export const makeLinkedHotbedControllerResolver = Effect.gen(function* () {
  const link = yield* Effect.serviceOption(DockyardLink);
  const secrets = yield* Effect.serviceOption(ServerSecretStore);
  return Effect.fn("DockyardLink.resolveLinkedHotbedController")(function* () {
    if (Option.isSome(link)) {
      const creds = yield* link.value.credentials;
      return creds ? hotbedControllerForDockyardOrigin(creds.origin) : undefined;
    }
    if (Option.isNone(secrets)) return undefined;
    const saved = yield* secrets.value
      .get(secretName)
      .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
    if (Option.isNone(saved) || saved.value.byteLength !== 32) return undefined;
    return hotbedControllerForDockyardOrigin(origin);
  });
});

function parseAccount(value: unknown): DockyardLinkAccount | undefined {
  const decoded = decodeAccount(value);
  return decoded._tag === "Some" ? decoded.value : undefined;
}
export interface DockyardMachineCredentials {
  readonly origin: string;
  readonly key: string;
  readonly environmentId: string;
}

export interface DockyardBrowserLoginContext {
  readonly origin: string;
  readonly key: string;
  readonly environmentId: string;
  readonly label: string;
}

class LinkFailure extends Schema.TaggedError<LinkFailure>()("DockyardLinkFailure", {
  cause: Schema.Defect(),
}) {}
export class DockyardLink extends Context.Service<
  DockyardLink,
  {
    readonly command: (action: DockyardLinkAction) => Effect.Effect<DockyardLinkState, LinkFailure>;
    readonly credentials: Effect.Effect<DockyardMachineCredentials | null>;
    readonly prepareBrowserLogin: Effect.Effect<DockyardBrowserLoginContext | null, LinkFailure>;
    readonly completeBrowserLogin: (input: {
      readonly key: string;
      readonly account?: unknown;
    }) => Effect.Effect<DockyardLinkState, LinkFailure>;
  }
>()("t3/cloud/DockyardLink") {}

/** Narrow read-only DockyardLink seam for tests that only exercise D7 Cloud credentials. */
export const layerTest = (credentials: DockyardMachineCredentials | null) =>
  Layer.succeed(
    DockyardLink,
    DockyardLink.of({
      command: Effect.fn("DockyardLink.testCommand")(() =>
        Effect.succeed({ status: credentials ? "linked" : "idle", origin }),
      ),
      prepareBrowserLogin: Effect.succeed(null),
      completeBrowserLogin: Effect.fn("DockyardLink.testCompleteBrowserLogin")(() =>
        Effect.succeed({ status: "linked", origin }),
      ),
      credentials: Effect.succeed(credentials),
    }),
  );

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
  let account: DockyardLinkAccount | undefined;
  let paused: string | undefined;
  let pending:
    | { key: string; challenge?: string; code: string; token: string; expires: number }
    | undefined;
  const start = Effect.fn("DockyardLink.start")(function* (next: string) {
    key = next;
    paused = undefined;
    pending = undefined;
    active = yield* forkParkedFiber(serve(next)).pipe(Effect.provideService(Scope.Scope, scope));
  });
  const saved = yield* secrets.get(secretName).pipe(Effect.orElseSucceed(() => null));
  // A signed-out profile retains its machine identity, but must finish a fresh browser challenge.
  if (saved?._tag === "Some") {
    const bytes = Buffer.from(saved.value);
    if (bytes.length === 32) yield* start(bytes.toString("base64url"));
    else if (bytes.length === 33 && bytes[0] === 0)
      paused = bytes.subarray(1).toString("base64url");
  }
  const remote = Effect.fn("DockyardLink.remote")(function* (
    secret: string,
    method: "GET" | "POST" | "DELETE",
    challenge?: string,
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
          headers: {
            Authorization: "Bearer " + secret,
            ...(challenge ? { "X-D7-Challenge": challenge } : {}),
          },
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        });
        if (!res.ok) throw new Error("D7 connection failed");
        return (await res.json()) as {
          linked?: boolean;
          account?: unknown;
          token?: string;
          code?: string;
          challenge?: string;
        };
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
    if (action === "signOut") {
      if (key) {
        yield* secrets.set(
          secretName,
          Buffer.concat([Buffer.of(0), Buffer.from(key, "base64url")]),
        );
        paused = key;
      }
      pending = undefined;
      key = undefined;
      account = undefined;
      if (active) yield* Fiber.interrupt(active);
      active = undefined;
      return { status: "signedOut", origin };
    }
    let linkedCheck: { linked?: boolean; account?: unknown } | undefined;
    if (key && action !== "unlink") {
      linkedCheck = yield* remote(key, "GET").pipe(
        Effect.orElseSucceed(() => ({ linked: true, account })),
      );
      if (linkedCheck.linked) {
        const parsed = parseAccount(linkedCheck.account);
        if (parsed) account = parsed;
      }
    }
    if (action === "unlink" || (key && !linkedCheck?.linked)) {
      const current = key ?? paused ?? pending?.key;
      if (action === "unlink" && current) yield* remote(current, "DELETE");
      if (active) yield* Fiber.interrupt(active);
      yield* secrets.remove(secretName);
      paused = undefined;
      key = undefined;
      account = undefined;
      active = undefined;
      pending = undefined;
      return { status: "idle", origin };
    }
    if (key) return { status: "linked", origin, ...(account ? { account } : {}) };
    const now = yield* Clock.currentTimeMillis;
    if (pending && (action === "start" || action === "poll")) {
      const pendingCheck = yield* remote(pending.key, "GET", pending.challenge);
      if (pendingCheck.linked) {
        account = parseAccount(pendingCheck.account);
        yield* secrets.set(secretName, Buffer.from(pending.key, "base64url"));
        yield* start(pending.key);
        return { status: "linked", origin, ...(account ? { account } : {}) };
      }
    }
    if (pending && action === "poll" && pending.expires <= now) pending = undefined;
    if ((action === "start" || (action === "startup" && !paused)) && !pending) {
      const next =
        paused && (yield* remote(paused, "GET")).linked
          ? paused
          : Buffer.from(yield* random.randomBytes(32)).toString("base64url");
      const { token, code, challenge } = yield* remote(next, "POST");
      if (next === paused && !challenge)
        return yield* new LinkFailure({ cause: "Missing D7 challenge" });
      if (!token || !code) return yield* new LinkFailure({ cause: "Invalid D7 response" });
      pending = {
        key: next,
        token,
        code,
        ...(challenge ? { challenge } : {}),
        expires: now + 600000,
      };
      yield* Effect.forkIn(
        Effect.gen(function* () {
          while (pending?.token === token) {
            yield* Effect.sleep("2 seconds");
            yield* lock.withPermits(1)(
              Effect.suspend(() =>
                pending?.token === token ? command("poll").pipe(Effect.ignore) : Effect.void,
              ),
            );
          }
        }),
        scope,
      );
    }
    return pending
      ? { status: "waiting", code: pending.code, token: pending.token, origin }
      : { status: paused ? "signedOut" : "idle", origin };
  });
  return DockyardLink.of({
    command: Effect.fn("DockyardLink.serialized")((action: DockyardLinkAction) =>
      lock
        .withPermits(1)(command(action))
        .pipe(Effect.mapError((cause) => new LinkFailure({ cause }))),
    ),
    credentials: Effect.suspend(() => {
      const currentKey = key;
      if (!currentKey) return Effect.succeed(null);
      return environment.getDescriptor.pipe(
        Effect.map((descriptor) => ({
          origin,
          key: currentKey,
          environmentId: descriptor.environmentId,
        })),
      );
    }),
    prepareBrowserLogin: lock.withPermits(1)(
      Effect.gen(function* () {
        const descriptor = yield* environment.getDescriptor;
        const chosenKey =
          key ??
          paused ??
          pending?.key ??
          Buffer.from(yield* random.randomBytes(32)).toString("base64url");
        return {
          origin,
          key: chosenKey,
          environmentId: descriptor.environmentId,
          label: descriptor.label,
        } satisfies DockyardBrowserLoginContext;
      }),
    ),
    completeBrowserLogin: Effect.fn("DockyardLink.completeBrowserLogin")(
      (input: { readonly key: string; readonly account?: unknown }) =>
        lock
          .withPermits(1)(
            Effect.gen(function* () {
              const parsed = parseAccount(input.account);
              if (parsed) account = parsed;
              if (key !== input.key) {
                if (active) yield* Fiber.interrupt(active);
                active = undefined;
                yield* secrets.set(secretName, Buffer.from(input.key, "base64url"));
                yield* start(input.key);
              }
              return {
                status: "linked" as const,
                origin,
                ...(account ? { account } : {}),
              } satisfies DockyardLinkState;
            }),
          )
          .pipe(Effect.mapError((cause) => new LinkFailure({ cause }))),
    ),
  });
});
