import { describe, expect, it } from "vite-plus/test";

import {
  buildSidePanelBootstrapScript,
  buildSidePanelContentSecurityPolicy,
  injectSidePanelBootstrap,
  rewriteSidePanelHtmlPaths,
  SIDE_PANEL_IFRAME_SANDBOX,
  SIDE_PANEL_WEBMCP_PROTOCOL,
} from "./sidePanelWebMcp.ts";

describe("sidePanelWebMcp", () => {
  it("rewrites root-relative HTML asset paths while preserving external, relative, and already-prefixed paths", () => {
    const base = "/api/side-panels/t/tok.sig/global%3Ademo";
    const input = [
      '<link rel="stylesheet" href="/assets/app.css">',
      '<script src="/main.js"></script>',
      '<script src="//cdn.example.com/lib.js"></script>',
      '<a href="https://example.com/docs">Docs</a>',
      '<img src="./icon.png">',
      `<form action="${base}/submit"></form>`,
      '<form action="/api/save"></form>',
    ].join("\n");

    const output = rewriteSidePanelHtmlPaths(input, base);
    expect(output).toContain(`href="${base}/assets/app.css"`);
    expect(output).toContain(`src="${base}/main.js"`);
    expect(output).toContain('src="//cdn.example.com/lib.js"');
    expect(output).toContain('href="https://example.com/docs"');
    expect(output).toContain('src="./icon.png"');
    expect(output).toContain(`action="${base}/submit"`);
    expect(output).toContain(`action="${base}/api/save"`);
  });

  it("injects the WebMCP bootstrap right after <head> and safely escapes script-breaking JSON", () => {
    const html = "<!doctype html><html><head><title>Panel</title></head><body>Hi</body></html>";
    const injected = injectSidePanelBootstrap(html, {
      proxyBasePath: "/api/side-panels/t/tok/global%3Ademo",
      pluginKey: "global:demo",
      pluginId: "demo</script>",
    });

    const headIndex = injected.indexOf("<head>");
    const scriptIndex = injected.indexOf("<script data-t3-side-panel-bootstrap>");
    const titleIndex = injected.indexOf("<title>");
    expect(headIndex).toBeGreaterThan(-1);
    expect(scriptIndex).toBe(headIndex + "<head>".length);
    expect(scriptIndex).toBeLessThan(titleIndex);
    expect(injected).toContain(SIDE_PANEL_WEBMCP_PROTOCOL);
    expect(injected).not.toContain("demo</script>");
    expect(injected).toContain("demo\\u003c/script\\u003e");
  });

  it("exposes both document.modelContext and navigator.modelContext plus theme tokens and suggestPrompt", () => {
    const script = buildSidePanelBootstrapScript({
      proxyBasePath: "/api/side-panels/t/tok/global%3Ademo",
      pluginKey: "global:demo",
      pluginId: "demo",
    });
    expect(script).toContain('Object.defineProperty(document,"modelContext"');
    expect(script).toContain('Object.defineProperty(navigator,"modelContext"');
    expect(script).toContain("window.t3SidePanel=");
    expect(script).toContain("getThemeTokens");
    expect(script).toContain("suggestPrompt");
    expect(script).toContain('root.style.setProperty("--t3-"+name,val)');
    expect(script).toContain('root.style.setProperty("--"+name,val)');
    expect(script).toContain("event.source!==window.parent");
  });

  it("builds a path-scoped CSP locking the iframe to its own proxy prefix", () => {
    const csp = buildSidePanelContentSecurityPolicy({
      origin: "https://remote.example:8443",
      proxyBasePath: "/api/side-panels/t/tok.sig/repo%3Aproj%3Aboard",
    });
    const prefix = "https://remote.example:8443/api/side-panels/t/tok.sig/repo%3Aproj%3Aboard/";
    const wsPrefix = "wss://remote.example:8443/api/side-panels/t/tok.sig/repo%3Aproj%3Aboard/";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`script-src ${prefix} 'unsafe-inline' blob:`);
    expect(csp).toContain(`connect-src ${prefix} ${wsPrefix} data: blob:`);
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain(`form-action ${prefix}`);
    expect(csp).toContain(`sandbox ${SIDE_PANEL_IFRAME_SANDBOX}`);
  });
});
