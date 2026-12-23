import { createSidePanelEnvironmentAtoms } from "@t3tools/client-runtime/state/sidePanels";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SidePanelPlugin } from "@t3tools/contracts/sidePanel";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";

export const sidePanelEnvironment = createSidePanelEnvironmentAtoms(connectionAtomRuntime);

const NO_PLUGINS: ReadonlyArray<SidePanelPlugin> = [];

export function useSidePanelPlugins(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null | undefined,
) {
  const query = useEnvironmentQuery(
    environmentId === null || !projectId
      ? null
      : sidePanelEnvironment.plugins({ environmentId, input: { projectId } }),
  );
  return {
    plugins: query.data?.plugins ?? NO_PLUGINS,
    loaded: query.data !== null,
    error: query.error,
  };
}
