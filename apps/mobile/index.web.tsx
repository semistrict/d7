import "./src/web-polyfills";
import "./web-fonts.css";

import { createElement, useEffect, useState, type ComponentType } from "react";
import { createRoot } from "react-dom/client";

import { waitForEarlyStartup } from "./src/startup";
import App from "./src/App";

function LaunchRoot() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let active = true;
    void waitForEarlyStartup()
      .catch(() => undefined)
      .then(() => {
        if (active) setReady(true);
      });
    return () => {
      active = false;
    };
  }, []);

  if (!ready) return null;
  return createElement(App as ComponentType);
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(createElement(LaunchRoot));
}
