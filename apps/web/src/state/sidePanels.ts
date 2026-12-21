import { createSidePanelEnvironmentAtoms } from "@t3tools/client-runtime/state/sidePanels";

import { connectionAtomRuntime } from "../connection/runtime";

export const sidePanelEnvironment = createSidePanelEnvironmentAtoms(connectionAtomRuntime);
