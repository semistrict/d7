import { useAtomValue } from "@effect/atom-react";
import { createSidePanelsEnvironmentAtoms } from "@t3tools/client-runtime/state/sidePanels";
import type { EnvironmentId, ProjectId, SidePanelSnapshot } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";
import { environmentSession } from "./session";

export const sidePanelsEnvironment = createSidePanelsEnvironmentAtoms(connectionAtomRuntime);

const EMPTY_PANELS: ReadonlyArray<SidePanelSnapshot> = [];

export function useSidePanels(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null | undefined,
): {
  readonly panels: ReadonlyArray<SidePanelSnapshot>;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const resolve = useMessages();
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : sidePanelsEnvironment.subscribe({
          environmentId,
          input: projectId ? { projectId } : {},
        }),
    resolve,
  );
  return {
    panels: query.data?.panels ?? EMPTY_PANELS,
    loaded: query.data !== null,
    error: query.error,
    refresh: query.refresh,
  };
}

export function useEnvironmentHttpBaseUrl(environmentId: EnvironmentId | null): string | null {
  const prepared = useAtomValue(
    environmentId === null
      ? environmentSession.preparedConnectionValueAtom("" as EnvironmentId)
      : environmentSession.preparedConnectionValueAtom(environmentId),
  );
  if (environmentId === null || Option.isNone(prepared)) return null;
  return prepared.value.httpBaseUrl;
}
