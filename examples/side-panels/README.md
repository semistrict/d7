# Side panel examples

A small sample project with three side panels. A side panel is any process that serves a web page: Dockyard 7 runs it, shows the page beside the chat, and lets the thread's agent call the tools the page registers.

| Panel                                     | What it wraps                                                    | Try asking                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [CI Test Results](panels/gh-test-results) | A page written for this example                                  | "Which tests are failing in the CI panel?"                                 |
| [Architecture](panels/architecture)       | [Excalidraw](https://github.com/excalidraw/excalidraw), from npm | "Read src/ and draw how a search request flows in the Architecture panel." |
| [Profiler](panels/profiler)               | [speedscope](https://github.com/jlfwong/speedscope), from npm    | "Search feels slow. Profile it in the Profiler panel."                     |

## Run them

Two panels have npm dependencies:

```sh
npm install --prefix panels/architecture
npm install --prefix panels/profiler
```

Then add this folder as a project, open the right panel, pick a side panel, and choose **Trust & launch**. The panels are declared in [t3.json](t3.json).

CI Test Results shows sample data. Set `GITHUB_REPO` to `owner/name` in its `env` to read a real repository through the `gh` CLI.

## Write your own

The quickest way is to ask an agent in any thread: "Build me a side panel that …". It installs the panel, and the panel hot reloads as you both edit it. See [Side panels](../../docs/user/side-panels.md).

By hand: start a web server on `HOST` and `PORT`, then register tools in the page:

```js
document.modelContext.registerTool({
  name: "show_file",
  description: "Show a file in this panel.",
  inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } } },
  execute: ({ path }) => showFile(path),
});
```

- **Match the app's look:** use the CSS variables the panel receives, such as `var(--background)` and `var(--primary)`. `window.t3SidePanel.getTheme()` and `onThemeChange()` report light or dark. The theme can arrive before or after your script runs, so handle both.
- **Hand work to the agent:** `window.t3SidePanel.suggestPrompt(text, { label })` offers a prompt above the composer. The user decides whether to send it.
- **Know the sandbox:** a panel can only reach its own server. Bundle fonts and scripts instead of loading them from a CDN, and keep data on the server: `localStorage` is cleared on reload.
