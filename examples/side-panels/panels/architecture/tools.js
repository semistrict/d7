import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { planDiagram, readDiagram } from "./diagram.js";

const STEP_MS = 160;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const string = (description) => ({ type: "string", description });
const integer = (description) => ({ type: "integer", minimum: 0, description });

export const fitDiagram = (api, elements) =>
  api.scrollToContent(elements, { fitToViewport: true, viewportZoomFactor: 0.82, animate: false });

export function registerTools(api) {
  const tools = [
    {
      name: "read_diagram",
      description:
        "Read the architecture diagram as nodes, edges and notes, including anything the user drew by hand.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      execute: () => readDiagram(api.getSceneElements()),
    },
    {
      name: "draw_diagram",
      description:
        "Draw nodes and arrows on the canvas. Nodes sit on a grid (2 to 3 columns fits the panel best); put connected nodes in neighbouring cells. Reusing a node id replaces that node; everything else stays unless clear is true.",
      inputSchema: {
        type: "object",
        required: ["nodes", "edges"],
        properties: {
          clear: { type: "boolean", description: "Erase the canvas first." },
          nodes: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "label", "kind", "column", "row"],
              properties: {
                id: string("Short stable id, such as cache"),
                label: string("Name shown in the box, at most 18 characters"),
                kind: { enum: ["service", "module", "store", "external"] },
                file: string("Source file this node stands for"),
                column: integer("Grid column, from 0"),
                row: integer("Grid row, from 0"),
              },
            },
          },
          edges: {
            type: "array",
            items: {
              type: "object",
              required: ["from", "to"],
              properties: {
                from: string("Source node id"),
                to: string("Target node id"),
                label: string("One or two words"),
              },
            },
          },
        },
      },
      execute: async (input) => {
        // Excalidraw sizes labels as it creates them, so its font has to be there first.
        await document.fonts.load("18px Excalifont");
        const { kept, groups } = planDiagram(api.getSceneElements(), input);
        const all = [...kept, ...groups.flat()];
        fitDiagram(api, all);
        let shown = kept;
        for (const group of groups) {
          shown = [...shown, ...group];
          api.updateScene({ elements: shown, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
          await pause(STEP_MS);
        }
        return { drawn: groups.length, saved: "docs/architecture.excalidraw" };
      },
    },
    {
      name: "highlight_nodes",
      description: "Select nodes on the canvas to point the user at them.",
      inputSchema: {
        type: "object",
        required: ["ids"],
        properties: { ids: { type: "array", items: { type: "string" } } },
      },
      execute: ({ ids }) => {
        const present = new Set(api.getSceneElements().map((element) => element.id));
        const selected = ids.filter((id) => present.has(id));
        api.updateScene({
          appState: { selectedElementIds: Object.fromEntries(selected.map((id) => [id, true])) },
        });
        return { selected };
      },
    },
  ];

  const controller = new AbortController();
  for (const tool of tools) {
    document.modelContext.registerTool(tool, { signal: controller.signal });
  }
  return () => controller.abort();
}
