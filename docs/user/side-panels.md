# Side panels

A side panel shows a [Flamingo](https://flamingo.semistrict.com) page beside a thread: a board, a chart, a test viewer, or anything else a web page can do. The thread's agent can work with it too. The page keeps its data in Flamingo, so it is there whenever you open the panel again, on any of your computers.

## Add one

Ask the agent in the thread:

> Build me a side panel that charts our benchmark results, with a tool that lets you add a run.

The agent publishes the page in Flamingo and opens it beside the chat. There is nothing to set up: Dockyard 7 tells Flamingo who you are, so neither you nor the agent logs in to it.

To show a page that exists already, open the right panel, choose **+ → Add Flamingo page…**, and enter its address.

Panels show pages made in Dockyard 7. A page you made with a separate Flamingo login does not open in one. Closing the tab keeps the panel on the thread, so you can open it again from **+**. **Remove from thread** takes it off the thread and leaves the page in Flamingo.

## Sharing a thread

Teammates who can see your thread can open its panels from the panels button at the top. What they can do there is up to the page:

- They see a page only if they are members of the workspace it was made in, signed in to Dockyard 7 as themselves. By default every member can read it.
- By default they can look and scroll, but not change anything. To let them, change the page's [Security Rules](https://flamingo.semistrict.com/docs/auth-and-permissions). Flamingo records who made each change. Admins of the GitHub organization can always change its pages.

## Forking a thread

A fork gets its own copy of every panel with its data, whether you fork your own thread or a teammate's. The copy is made when you first open the fork, and belongs to you. Changes in one thread do not reach the other.

A message that a fork inherited belongs to the thread it came from, so forking from it copies that thread's panels.

## What agents can do

Agents can open, use, and remove a thread's panels. They always reach the page's data through Flamingo. Tools the page itself offers work only while a window shows the thread.

A page can also suggest a prompt. It appears above the composer, and nothing is sent until you click **Send**.

## Write a page

Pages are ordinary [Flamingo sites](https://flamingo.semistrict.com/docs/hosted-sites). To fit in beside a thread:

- **Offer tools:** `document.modelContext.registerTool({ name, description, inputSchema, execute })`.
- **Match the app's colors:** use its CSS variables, such as `var(--background)`, `var(--foreground)`, and `var(--primary)`.
- **Suggest a prompt:** `site.host.suggestPrompt(text, { label })`, from a button.
- **Keep state in the database,** not in the page. That is what a reload, a teammate, and a fork see.

The [example pages](https://github.com/semistrict/d7/tree/main/examples/side-panels) are a starting point.

Side panels are available in the web and desktop apps.
