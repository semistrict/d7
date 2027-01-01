import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext } from "react";

/** Provides the active workstream's inline right panel ref to the text and PR rows inside it. */
export const WorkstreamPanelRefContext = createContext<ScopedThreadRef | null>(null);
