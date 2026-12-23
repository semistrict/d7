# Side panels

A side panel shows a web page beside a thread: a board, a chart, a test viewer, or anything else a web page can do. The thread's agent can use it too, through the tools the page offers. There are two kinds:

|                         | Flamingo page                                                  | Local page                                                           |
| ----------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------- |
| Where it runs           | In [Flamingo](https://flamingo.semistrict.com), which hosts it | On the thread's machine, served by a command                         |
| Good for                | Boards, trackers, and notes that people share                  | Anything that reads your files, runs programs, or wraps a local tool |
| Teammates               | Can use it, as far as the page's rules let them                | Can look, but not click or type                                      |
| When a thread is forked | Stays with the original thread                                 | Your own fork shows the same page; a teammate's fork leaves it out   |

## Add one

Ask the agent in the thread, and it picks the kind that fits:

> Build me a side panel that charts our benchmark results, with a tool that lets you add a run.

There is nothing to set up. For a Flamingo page, Dockyard 7 tells Flamingo who you are, so neither you nor the agent logs in to it. A local page asks you to click **Trust & launch** the first time, and again if its command, folder, or environment changes.

To open one that exists already, use **+** in the right panel. It lists the project's local pages, and **Add Flamingo page…** takes an address. Only Flamingo pages made in Dockyard 7 open there, not those made with a separate Flamingo login.

Closing the tab keeps the panel on the thread, so you can open it again from **+**. **Remove from thread** takes it off the thread. The page stays in Flamingo, or installed in the project.

## Local pages

A local page belongs to a project. All its threads share the one running process, and it can keep data between runs.

- **For yourself:** open **Settings → Projects**, find **Side panels**, and enter a name and the command that serves the page, for every project or just one. Pages you add this way start without asking.
- **For everyone on the repository:** list it under `sidePanels` in [`t3.json`](./t3-json.md). Each person approves it before it runs.

```json
{
  "sidePanels": [
    {
      "id": "benchmarks",
      "name": "Benchmarks",
      "command": "npx vite --host 127.0.0.1 --port $PORT --strictPort",
      "cwd": "panels/benchmarks"
    }
  ]
}
```

Once you trust a page, it runs with your access to files and the network, including any later change to the files its command runs. Trust it as you would trust running the repository's own scripts.

Agents can add, change, and remove local pages in threads with **Full access**.

## Sharing a thread

Teammates who can see your thread can open its panels from the panels button at the top.

- **Flamingo pages** open for members of the workspace they were made in, signed in to Dockyard 7 as themselves. By default members can read a page but not change it. To let them, change its [Security Rules](https://flamingo.semistrict.com/docs/auth-and-permissions). Flamingo records who made each change. Admins of the GitHub organization can always change its pages.
- **Local pages** can be seen and scrolled while they run on your machine. What teammates see is the page's own view of its data, so do not put anything in it that they should not read.

## Forking a thread

A fork starts without the original thread's Flamingo pages and their data, which Flamingo cannot copy. The original thread keeps them. To have one page beside both threads, open its address in the fork too: they then share its data.

A message that a fork inherited belongs to the thread it came from, so forking from it brings that thread's local pages.

## What agents can do

Agents can open, use, and remove a thread's panels. They always reach a Flamingo page's data through Flamingo. Tools the page itself offers work only while a window shows the thread.

A page can also suggest a prompt. It appears above the composer, and nothing is sent until you click **Send**.

## Write a page

Both kinds of page use the same few browser APIs:

- **Offer tools:** `document.modelContext.registerTool({ name, description, inputSchema, execute })`.
- **Match the app's colors:** use its CSS variables, such as `var(--background)`, `var(--foreground)`, and `var(--primary)`. `site.host.appearance` is `"light"` or `"dark"`, and `site.host.onChange(listener)` reports changes.
- **Suggest a prompt:** `site.host.suggestPrompt(text, { label })`, from a button.

A Flamingo page is an ordinary [Flamingo site](https://flamingo.semistrict.com/docs/hosted-sites). Keep its state in the database, not in the page. That is what a reload and a teammate see.

A local page is served by any web server that listens on `127.0.0.1` at the port in `PORT`:

- **Hot reload:** serve the page with a dev server such as Vite.
- **Keep data** in the folder `T3_SIDE_PANEL_STORAGE_DIR` names. SQLite works well there. The browser's own storage is empty after each reload.
- **Bundle scripts and fonts.** The page can reach only its own server, not other websites or the rest of the app.
- **Change things only in `POST`, `PUT`, or `DELETE` requests.** Those are refused for teammates; `GET` requests are not.

The [example panels](https://github.com/semistrict/d7/tree/main/examples/side-panels) include both kinds, among them one built around Excalidraw and one around speedscope.

Side panels are available in the web and desktop apps.
