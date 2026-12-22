import "@excalidraw/excalidraw/index.css";
import "./main.css";
import { Excalidraw } from "@excalidraw/excalidraw";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { readDiagram } from "./diagram.js";
import { fitDiagram, registerTools } from "./tools.js";

// Self-hosted fonts: the panel sandbox blocks Excalidraw's CDN fallback.
window.EXCALIDRAW_ASSET_PATH = new URL("./", window.location.href).href;

function useHostTheme() {
  const { host } = window.site;
  const [theme, setTheme] = useState(host.appearance ?? "light");
  useEffect(() => host.onChange(({ appearance }) => setTheme(appearance)), [host]);
  return theme;
}

const serialize = (elements) =>
  JSON.stringify({
    type: "excalidraw",
    version: 2,
    elements: elements.filter((element) => !element.isDeleted),
  });

/** Loads the diagram from the repo, then writes back changes. Nothing is written before the load. */
function useRepoScene() {
  const timer = useRef();
  const saved = useRef(null);
  const needsFit = useRef(false);
  const load = async () => {
    const { elements } = await (await fetch("/api/scene")).json();
    saved.current = serialize(elements);
    needsFit.current = elements.length > 0;
    return { elements, appState: { viewBackgroundColor: "transparent" } };
  };
  const save = (elements) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const body = serialize(elements);
      if (saved.current === null || body === saved.current) return;
      saved.current = body;
      void fetch("/api/scene", { method: "PUT", body });
    }, 400);
  };
  return { load, save, needsFit };
}

function suggestBuild(node, diagram) {
  const labels = new Map(diagram.nodes.map((entry) => [entry.id, entry.label]));
  const links = diagram.edges
    .filter((edge) => edge.from === node.id || edge.to === node.id)
    .map((edge) => `${labels.get(edge.from) ?? "?"} → ${labels.get(edge.to) ?? "?"}`);
  const where = links.length > 0 ? ` (${links.join(", ")})` : "";
  window.site.host.suggestPrompt(
    `Implement the "${node.label}" box I drew in the architecture diagram${where}. Read the diagram first, and match the existing code.`,
    { label: node.label },
  );
}

function App() {
  const [api, setApi] = useState(null);
  const [selected, setSelected] = useState(null);
  const theme = useHostTheme();
  const { load, save, needsFit } = useRepoScene();

  useEffect(() => (api ? registerTools(api) : undefined), [api]);

  const handleChange = (elements, appState) => {
    save(elements);
    if (api && needsFit.current && elements.length > 0) {
      needsFit.current = false;
      fitDiagram(api, elements);
    }
    const ids = Object.keys(appState.selectedElementIds);
    const node = readDiagram(elements).nodes.find((entry) => ids.includes(entry.id));
    const next =
      node?.label && node.drawnBy === "user" && !appState.editingTextElement ? node : null;
    setSelected((current) =>
      current?.id === next?.id && current?.label === next?.label ? current : next,
    );
  };

  return (
    <div className="app">
      <Excalidraw
        excalidrawAPI={setApi}
        initialData={load}
        onChange={handleChange}
        theme={theme}
        UIOptions={{ canvasActions: { toggleTheme: false, loadScene: false, export: false } }}
      />
      {selected ? (
        <button
          className="ask"
          type="button"
          onClick={() => suggestBuild(selected, readDiagram(api.getSceneElements()))}
        >
          Build “{selected.label}”
        </button>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root")).render(<App />);
