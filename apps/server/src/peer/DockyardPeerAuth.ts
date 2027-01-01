import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { type CloudPeerAccess, DEFAULT_CLOUD_PEER_ACCESS } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- constant-time comparison for loopback secret
import * as NodeCrypto from "node:crypto";

import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Loopback-only headers injected by `DockyardMachine` for requests arriving over the D7 Cloud host WebSocket. */
export const DOCKYARD_PEER_SECRET_HEADER = "x-t3-dockyard-peer-secret";
export const DOCKYARD_PEER_ENV_ID_HEADER = "x-t3-dockyard-peer-environment-id";
export const DOCKYARD_PEER_LABEL_HEADER = "x-t3-dockyard-peer-label";

/** Prefix shown on peer sessions authenticated through D7 Cloud. */
export const LINK_CLIENT_NAME_PREFIX = "D7 · ";

export type DockyardPeerAuthResult =
  | {
      readonly kind: "authenticated";
      readonly sessionId: AuthSessionId;
      readonly environmentId: string;
      readonly label: string;
      readonly access: AuthMcpClientAccess;
    }
  | { readonly kind: "disabled"; readonly message: string }
  | { readonly kind: "invalid" };

/** Computes the effective inbound peer access ceiling after applying any organization managed policy. */
export function effectiveCloudPeerAccess(
  setting: CloudPeerAccess,
  managedPolicy: ManagedPolicySummary | undefined,
): CloudPeerAccess {
  if (managedPolicy?.limits?.linkedEnvironments === false) return "off";
  if (setting === "off" || setting === "read-only") return setting;
  const ceiling = managedPolicy?.limits?.maxRuntimeMode;
  if (ceiling !== undefined && runtimeModeRank(setting) > runtimeModeRank(ceiling)) {
    return ceiling;
  }
  return setting;
}

const constantTimeEqual = (left: string, right: string): boolean => {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  return leftBuf.length === rightBuf.length && NodeCrypto.timingSafeEqual(leftBuf, rightBuf);
};

const decodePeerLabel = (raw: string | undefined, fallback: string): string => {
  if (!raw) return fallback;
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 ? decoded : fallback;
  } catch {
    return raw.trim() || fallback;
  }
};

/**
 * Authenticates loopback HTTP requests forwarded by `DockyardMachine` from another machine
 * signed into the same Dockyard 7 account. The secret is generated once per server process
 * in memory and never leaves this process.
 */
export class DockyardPeerAuth extends Context.Service<
  DockyardPeerAuth,
  {
    readonly secret: string;
    readonly effectiveAccess: Effect.Effect<CloudPeerAccess>;
    readonly isPeerRequest: (request: HttpServerRequest.HttpServerRequest) => boolean;
    readonly authenticate: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<DockyardPeerAuthResult>;
  }
>()("t3/peer/DockyardPeerAuth") {}

const make = Effect.fn("DockyardPeerAuth.make")(function* (options?: {
  readonly secret?: string;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const secret = options?.secret ?? Hex.encode(yield* random.randomBytes(32).pipe(Effect.orDie));

  const effectiveAccess = serverSettings.getSettings.pipe(
    Effect.map((settings) =>
      effectiveCloudPeerAccess(settings.cloudPeerAccess, serverSettings.managedPolicy),
    ),
    Effect.orElseSucceed(() =>
      effectiveCloudPeerAccess(DEFAULT_CLOUD_PEER_ACCESS, serverSettings.managedPolicy),
    ),
  );

  const isPeerRequest = (request: HttpServerRequest.HttpServerRequest): boolean =>
    request.headers[DOCKYARD_PEER_SECRET_HEADER] !== undefined;

  const authenticate = Effect.fn("DockyardPeerAuth.authenticate")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ): Effect.fn.Return<DockyardPeerAuthResult> {
    if (request.headers.origin !== undefined) return { kind: "invalid" };
    const presented = request.headers[DOCKYARD_PEER_SECRET_HEADER];
    if (typeof presented !== "string" || !constantTimeEqual(presented, secret)) {
      return { kind: "invalid" };
    }
    const callerEnvironmentId = request.headers[DOCKYARD_PEER_ENV_ID_HEADER]?.trim();
    if (!callerEnvironmentId) return { kind: "invalid" };
    const access = yield* effectiveAccess;
    if (access === "off") {
      const policyDisabled = serverSettings.managedPolicy?.limits?.linkedEnvironments === false;
      return {
        kind: "disabled",
        message: policyDisabled
          ? "Linked environments is turned off on this machine by its organization's policy."
          : "Access from other Dockyard 7 machines is turned off on this machine (Settings → Environments).",
      };
    }
    const callerLabel = decodePeerLabel(
      request.headers[DOCKYARD_PEER_LABEL_HEADER],
      callerEnvironmentId,
    );
    return {
      kind: "authenticated",
      sessionId: AuthSessionId.make(`d7-peer:${callerEnvironmentId}`),
      environmentId: callerEnvironmentId,
      label: `${LINK_CLIENT_NAME_PREFIX}${callerLabel}`,
      access,
    };
  });

  return DockyardPeerAuth.of({
    secret,
    effectiveAccess,
    isPeerRequest,
    authenticate,
  });
});

export const layer = Layer.effect(DockyardPeerAuth, make());
