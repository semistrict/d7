# Side panels

A side panel is a small web app that runs beside a thread. The thread's agent can use it too, through the tools its page registers. A panel can be anything that serves a web page: a test viewer, a drawing canvas, a profiler, or something you describe to an agent.

## Have an agent build one

Ask for it in any project thread:

> Build me a side panel that charts our benchmark results, with a tool that lets you add a run.

The agent writes the panel in the thread's checkout, installs it for the project, and opens it. Click **Trust & launch** the first time. From then on the panel updates in place as you or the agent edit its files, keeping what you typed or clicked where it can.

- You are asked again if the panel's command, folder, or port changes.
- A panel built in a worktree runs from that worktree. Once you merge it and the worktree is gone, it runs from the project's main folder.
- Agents can remove any panel, including ones you set up. Adding and removing need a thread in **Full access**.

## Add one yourself

- **For yourself:** open **Settings → Projects**, find **Side panels**, and enter a name and the command that starts it, for every project or just one. Panels you add this way start without asking.
- **For everyone on the repository:** list it under `sidePanels` in [`t3.json`](./t3-json.md). Each person clicks **Trust & launch** before it runs, and again if its command or environment changes.

```json
{
  "sidePanels": [
    {
      "id": "benchmarks",
      "name": "Benchmarks",
      "command": "npx vite --host 127.0.0.1 --port $PORT",
      "cwd": "panels/benchmarks"
    }
  ]
}
```

To use a panel from another repository, clone it and point `cwd` and `command` at the clone.

Each panel runs as one process, shared by all your threads. Remote projects run it on the remote machine and show it on yours.

## Write a panel

Start a web server on `$PORT`, then register tools in the page:

```js
document.modelContext.registerTool({
  name: "add_run",
  description: "Add a benchmark run to the chart.",
  inputSchema: { type: "object", required: ["ms"], properties: { ms: { type: "number" } } },
  execute: ({ ms }) => addRun(ms),
});
```

- **Hot reload:** serve the page with a dev server such as Vite.
- **Matching colors:** use the app's CSS variables, such as `var(--background)`, `var(--foreground)`, and `var(--primary)`.
- **Suggesting a prompt:** `window.t3SidePanel.suggestPrompt(text, { label })` offers a prompt above the composer. It is sent only if you choose to.
- **Sandbox:** a panel can reach only its own server, not other websites or the rest of the app. Bundle scripts and fonts, and keep data on the server, since `localStorage` is cleared on reload.

The [example panels](https://github.com/semistrict/d7/tree/main/examples/side-panels) include one built around Excalidraw and one around speedscope.
