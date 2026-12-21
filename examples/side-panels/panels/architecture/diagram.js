// Translates between Excalidraw elements and the small node/edge model agents work with.
import { convertToExcalidrawElements } from "@excalidraw/excalidraw";

const CELL = { width: 300, height: 170 };
const NODE = { width: 180, height: 80 };
const GAP = 8;
const FILL = {
  service: "#a5d8ff",
  module: "#d0bfff",
  store: "#b2f2bb",
  external: "#ffec99",
};
const SHAPES = new Set(["rectangle", "ellipse", "diamond"]);

const live = (elements) => elements.filter((element) => !element.isDeleted);

function labelOf(shape, elements) {
  const text = elements.find((element) => element.containerId === shape.id);
  return (text?.originalText ?? text?.text ?? "").replace(/\s+/g, " ").trim();
}

export function readDiagram(allElements) {
  const elements = live(allElements);
  const shapes = elements.filter((element) => SHAPES.has(element.type));
  return {
    nodes: shapes.map((shape) => ({
      id: shape.id,
      label: labelOf(shape, elements),
      ...(shape.customData?.file ? { file: shape.customData.file } : {}),
      drawnBy: shape.customData?.agent ? "agent" : "user",
    })),
    edges: elements
      .filter((element) => element.type === "arrow")
      .map((arrow) => ({
        from: arrow.startBinding?.elementId ?? null,
        to: arrow.endBinding?.elementId ?? null,
        label: labelOf(arrow, elements),
      })),
    notes: elements
      .filter((element) => element.type === "text" && !element.containerId)
      .map((element) => element.text),
  };
}

const center = (box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

/** Where the line from the box centre toward `target` leaves the box, plus a small gap. */
function exitPoint(box, target) {
  const from = center(box);
  const dx = target.x - from.x;
  const dy = target.y - from.y;
  const scale = Math.min(
    dx ? (box.width / 2 + GAP) / Math.abs(dx) : Infinity,
    dy ? (box.height / 2 + GAP) / Math.abs(dy) : Infinity,
  );
  return { x: from.x + dx * scale, y: from.y + dy * scale };
}

function makeNode(node) {
  return convertToExcalidrawElements(
    [
      {
        type: node.kind === "store" ? "ellipse" : "rectangle",
        id: node.id,
        x: node.column * CELL.width,
        y: node.row * CELL.height,
        ...NODE,
        backgroundColor: FILL[node.kind] ?? FILL.module,
        fillStyle: "solid",
        roundness: { type: 3 },
        customData: { agent: true, file: node.file },
        label: { text: node.label, fontSize: 18 },
      },
    ],
    { regenerateIds: false },
  );
}

function crosses(box, from, to) {
  return Array.from({ length: 21 }, (_, step) => step / 20).some((t) => {
    const x = from.x + (to.x - from.x) * t;
    const y = from.y + (to.y - from.y) * t;
    return x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height;
  });
}

/** A point to bend the arrow through when another box sits on the straight line, else null. */
function detour(source, target, boxes) {
  const from = center(source);
  const to = center(target);
  const blocked = boxes.some((box) => box !== source && box !== target && crosses(box, from, to));
  if (!blocked) return null;
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const reach = NODE.width * 0.72;
  return {
    x: (from.x + to.x) / 2 + ((to.y - from.y) / length) * reach,
    y: (from.y + to.y) / 2 - ((to.x - from.x) / length) * reach,
  };
}

function makeEdge(edge, source, target, boxes) {
  const bend = detour(source, target, boxes);
  const start = exitPoint(source, bend ?? center(target));
  const end = exitPoint(target, bend ?? center(source));
  const relative = (point) => [point.x - start.x, point.y - start.y];
  const group = convertToExcalidrawElements([
    {
      type: "arrow",
      x: start.x,
      y: start.y,
      points: [start, ...(bend ? [bend] : []), end].map(relative),
      roundness: { type: 2 },
      customData: { agent: true },
      ...(edge.label ? { label: { text: edge.label, fontSize: 14 } } : {}),
    },
  ]);
  const arrow = group.find((element) => element.type === "arrow");
  arrow.startBinding = { elementId: source.id, focus: 0, gap: GAP };
  arrow.endBinding = { elementId: target.id, focus: 0, gap: GAP };
  for (const box of [source, target]) {
    box.boundElements = [...(box.boundElements ?? []), { id: arrow.id, type: "arrow" }];
  }
  return group;
}

/** Returns the elements to keep and the groups to add, one per node or edge, in drawing order. */
export function planDiagram(allElements, { nodes = [], edges = [], clear = false }) {
  const replaced = new Set(nodes.map((node) => node.id));
  const kept = clear
    ? []
    : live(allElements)
        .filter((element) => !replaced.has(element.id) && !replaced.has(element.containerId))
        .map((element) => ({ ...element }));
  const nodeGroups = nodes.map(makeNode);
  const boxes = new Map(
    [...kept, ...nodeGroups.flat()]
      .filter((element) => SHAPES.has(element.type))
      .map((element) => [element.id, element]),
  );
  const edgeGroups = edges.map((edge) => {
    const source = boxes.get(edge.from);
    const target = boxes.get(edge.to);
    if (!source || !target) {
      throw new Error(`Edge ${edge.from} -> ${edge.to} refers to a node that does not exist.`);
    }
    return makeEdge(edge, source, target, [...boxes.values()]);
  });
  return { kept, groups: [...nodeGroups, ...edgeGroups] };
}
