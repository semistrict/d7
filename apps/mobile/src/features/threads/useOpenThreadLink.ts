import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Option from "effect/Option";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveThreadLink } from "../../state/entities";
import { environmentSession } from "../../state/session";
import { RegistryContext } from "@effect/atom-react";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useContext } from "react";

import { useLinkedEnvironmentNameReader } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";

/** The thread link `href` is, in text from `environmentId`, whose own server's links count too. */
export function parseMessageThreadLink(href: string, environmentId: EnvironmentId) {
  const connection = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  return parseThreadLinkHref(href, Option.isSome(connection) ? [connection.value.httpBaseUrl] : []);
}

/** The thread `href` opens from text in `environmentId`. Null when it is no thread link. */
export function resolveMessageThreadLink(
  href: string,
  environmentId: EnvironmentId,
): ScopedThreadRef | null {
  const link = parseMessageThreadLink(href, environmentId);
  if (!link) return null;
  const resolved = resolveThreadLink((atom) => appAtomRegistry.get(atom), link, environmentId);
  if (resolved !== null || link.environmentId !== null) return resolved;
  // A v1 link names no environment, so it falls back to this message's.
  return scopeThreadRef(environmentId, link.threadId);
}

/**
 * Opens a thread that a link or chip in `viaEnvironmentId` points at: in place when this app is
 * connected to its environment, else read-only through `viaEnvironmentId`'s link to it.
 */
export function useOpenThreadLink(viaEnvironmentId: EnvironmentId | null) {
  const registry = useContext(RegistryContext);
  const openThread = useOpenLinkedThread();
  const openLinkedRead = useOpenLinkedThreadRead();
  const linkedName = useLinkedEnvironmentNameReader(viaEnvironmentId);
  return (thread: ScopedThreadRef, title: string | null = null) => {
    const label = linkedName(thread.environmentId);
    const own = registry.get(environmentPresentations.presentationAtom(thread.environmentId));
    if (
      viaEnvironmentId !== null &&
      label !== undefined &&
      resolveLinkedThreadOpen({
        environmentId: thread.environmentId,
        viaEnvironmentId,
        own: own ? { connected: own.connection.phase === "connected" } : undefined,
        linked: true,
      }) === "linked"
    ) {
      openLinkedRead(thread, { viaEnvironmentId, label }, title);
      return;
    }
    openThread({
      environmentId: String(thread.environmentId),
      threadId: String(thread.threadId),
    });
  };
}
