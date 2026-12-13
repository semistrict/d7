import { createElement, useEffect, useState, type ComponentType } from "react";
import { createRoot } from "react-dom/client";

import "./web-fonts.css";

// React Native libraries expect __DEV__ and process.env on globalThis.
const g = globalThis as unknown as {
  __DEV__?: boolean;
  process?: { env?: Record<string, string | undefined> };
};
if (typeof g.__DEV__ === "undefined") {
  g.__DEV__ = process.env.NODE_ENV !== "production";
}
if (!g.process) {
  g.process = { env: {} };
}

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
