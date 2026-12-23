import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";

/** Names this browser tab to the server, which sends requests to each connected tab. */
export const WEB_CLIENT_ID = `web:${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

const REMEMBERED_REQUESTS = 512;

/**
 * Receives requests the server sends this tab for an environment. The returned `retain` keeps the
 * subscription open until every holder has released it. Each request is handled once, although a
 * new subscription can start with the last message again.
 */
export function createServerRequestBridge<
  Message,
  Request extends { readonly requestId: string },
>(options: {
  readonly messages: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<Message, unknown>>;
  readonly requestsIn: (message: Message) => ReadonlyArray<Request>;
  readonly handle: (environmentId: EnvironmentId, request: Request) => void;
  readonly onMessage?: (environmentId: EnvironmentId, message: Message) => void;
}): (environmentId: EnvironmentId) => () => void {
  const connections = new Map<
    EnvironmentId,
    { readonly unsubscribe: () => void; holders: number }
  >();
  const handled = new Set<string>();

  const receive = (environmentId: EnvironmentId, request: Request) => {
    if (handled.has(request.requestId)) return;
    handled.add(request.requestId);
    if (handled.size > REMEMBERED_REQUESTS) {
      const oldest = handled.values().next().value;
      if (oldest !== undefined) handled.delete(oldest);
    }
    options.handle(environmentId, request);
  };

  const release = (environmentId: EnvironmentId) => {
    const connection = connections.get(environmentId);
    if (!connection) return;
    connection.holders -= 1;
    if (connection.holders > 0) return;
    connection.unsubscribe();
    connections.delete(environmentId);
  };

  return (environmentId) => {
    const existing = connections.get(environmentId);
    if (existing) {
      existing.holders += 1;
    } else {
      const unsubscribe = appAtomRegistry.subscribe(
        options.messages(environmentId),
        (result) => {
          if (!AsyncResult.isSuccess(result)) return;
          options.onMessage?.(environmentId, result.value);
          for (const request of options.requestsIn(result.value)) receive(environmentId, request);
        },
        { immediate: true },
      );
      connections.set(environmentId, { unsubscribe, holders: 1 });
    }
    return () => release(environmentId);
  };
}
