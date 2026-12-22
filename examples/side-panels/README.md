# Example side panels

A side panel is a web page shown beside a thread, which the thread's agent can use too. See [Side panels](../../docs/user/side-panels.md) for what they can do.

## Local pages

A command on your machine serves these, so they can read files and run programs. This folder is a small sample project, and its [t3.json](t3.json) lists all three.

| Panel                                     | What it wraps                                                    | Try asking                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [CI Test Results](panels/gh-test-results) | A page written for this example                                  | "Which tests are failing in the CI panel?"                                 |
| [Architecture](panels/architecture)       | [Excalidraw](https://github.com/excalidraw/excalidraw), from npm | "Read src/ and draw how a search request flows in the Architecture panel." |
| [Profiler](panels/profiler)               | [speedscope](https://github.com/jlfwong/speedscope), from npm    | "Search feels slow. Profile it in the Profiler panel."                     |

Two of them have npm dependencies:

```sh
npm install --prefix panels/architecture
npm install --prefix panels/profiler
```

Then add this folder as a project, open the right panel, pick a side panel, and choose **Trust & launch**.

CI Test Results shows sample data. To read a real repository through the `gh` CLI, add `"env": { "GITHUB_REPO": "owner/name" }` to its entry in `t3.json`.

## Flamingo pages

[Flamingo](https://flamingo.semistrict.com) hosts these, so there is nothing to run and teammates can use them too.

- **[launch-checklist](launch-checklist/index.html)**: a list you and the agent work through together. It shows live data, three tools for the agent, and a prompt the page suggests.

To use it, ask the agent in a thread:

> Publish examples/side-panels/launch-checklist with Flamingo and open it as a side panel.

By default only the owners of a page's database can change its data, and the rest of the workspace can look. To let teammates check items off, add this to the database's rules:

```
function isMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}
match /items/{itemId} {
  allow create, update: if isMember();
}
match /people/{uid} {
  allow create, update: if isMember() && request.auth.uid == uid;
}
```

Each item then shows who changed it last. Flamingo stamps every record with the id of its writer (`updatedBy`), and the second rule lets people set only their own name. In a fork's copy, everything starts under the name of whoever forked.
