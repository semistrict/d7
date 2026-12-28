# MCP servers and skills

T3 Code can add MCP servers to the agent sessions on an environment and hide skills from its
agents. Add, edit and remove servers in **Settings → Tools**, or ask an agent to add one: it asks you
for any key in a private card. Either way, a value marked **Secret** goes to T3 Code's secret store,
never into settings.json. You can also edit the environment's `<t3-home>/userdata/settings.json`
(`~/.t3/userdata/settings.json` by default) yourself. T3 Code reads the file as soon as it's saved.
Agent sessions get the change when they next start.

The mobile app lists each server once for all your environments. Tap one to sign in, change it, or add
it to more environments. A server's saved secrets stay on the environment that has them, so adding it
to another one asks for them again.

**Found in your agents** lists the servers Claude, Codex, Grok Build, Kiro,
GitHub Copilot, Antigravity and fx load from their own config files on that environment. **Add** copies one
into T3 Code's list, so every agent gets it. `${NAME}` references come along; keys and other values
written into the agent's config don't, so the form asks for them again. T3 Code never changes those
files. A server that signs in with OAuth needs signing in again in T3 Code.

If the file isn't valid JSON or holds a value T3 Code can't read, T3 Code runs on default settings
until the file is fixed. The server log says what it couldn't read.

## MCP servers

Servers go under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters. Otherwise the JSON from a server's docs
works as written. Never put a key or token in this file. Name an environment variable instead, as
`${NAME}`, `${NAME:-default}` or `${env:NAME}`:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

T3 Code fills in variables when an agent session starts, from the environment T3 Code runs in. On
macOS and Linux it also reads them from your login shell, so an `export` in your shell profile works
for the desktop app too. A server that names a variable that isn't set is left out of the session,
and the server log says which variable.

A key an agent saved shows in the file as an empty value with `"valueRedacted": true`. Leave that
line as it is to keep the key. Keys are stored under the server's name, so after renaming a server,
ask an agent to set its keys again. T3 Code reads a value you write as written: a key typed into the
file reaches the server as written. Header values and OAuth client secrets show hidden in the app,
and the next settings save moves them to the secret store.

Most servers that sign in with OAuth need nothing more: the first agent session that uses one shows
a notice with a **Sign in** button. Some, such as Google's, only accept a client you registered with
them yourself. In Settings → Tools, edit the server and fill in **OAuth client**, or give that
client's ID and secret under `oauth` in the file, the secret as a `${NAME}` variable or saved by an
agent like any other key:

```json
{
  "mcpServers": {
    "gmail": {
      "url": "https://gmailmcp.googleapis.com/mcp/v1",
      "oauth": {
        "clientId": "1234-abc.apps.googleusercontent.com",
        "clientSecret": "${GMAIL_CLIENT_SECRET}"
      }
    }
  }
}
```

T3 Code signs in to such servers itself through its MCP gateway, and every agent that gets your
servers reaches them through T3 Code, which keeps the sign-in out of the agent's config. If an agent
was already signed in to a server you added here, sign in once more in T3 Code. To leave sign-in to
an agent, keep the server in that agent's own config instead.

The gateway also starts your T3 Code command servers on demand, for every agent that gets them. The
first session starts the server and saves the tool list the agent receives. Later sessions in the same project,
including other worktrees, see those tools immediately and start the server on first use.
Changing the server or its environment can require a new list. Servers that return a list
in multiple pages start with every session because the next page can depend on that process.

After 15 minutes, or longer if the server requests it, the next session that uses the server
refreshes the list in the background. If the tool list is empty, more than four hours old,
or the server reported a change and never sent a new list, the next session starts the server
to get a new list. Each session has its own process, so the server can ask for consent again
when it starts. If a connected server exits, the next call starts a new process. If startup
fails, open the command palette and select **Restart agent session**, or start a new thread.

A server stops soon after the agent that used it disconnects, or after about ten minutes if T3 Code
can't tell, and starts again on the next call. Changing or switching off a server stops it in open sessions too;
restart the agent session to use a changed one.
An OpenCode 2 server set by URL starts command servers itself, with every session, and Codex starts
them itself when an administrator manages its settings.

Servers an agent loads from its own config start as that agent starts them; add one to T3 Code to
start it on demand. Claude also handles startup for T3 Code's servers if an administrator manages MCP servers,
your settings allow or deny specific servers, your project sets `env` in Claude settings, or launch
flags change which servers or settings Claude loads.

If a server must start right away, such as to watch files or open a port, edit it in Settings → Tools
and turn on **Start with every session**. A server only one project uses has its
own choice; select the project first.

Set `"enabled": false` on a server to switch it off without removing it. The names `t3-code` and
`t3-code-direct` are taken by T3 Code's own servers.

These servers come on top of the ones each agent loads from its own config, which T3 Code never
edits. Claude, Codex, Grok Build, OpenCode, GitHub Copilot and the ACP agents (such as Kiro and Antigravity) get
them. An ACP agent that doesn't support URL servers gets only the command ones, plus the servers
T3 Code signed in to through the MCP gateway. OpenCode 1.x gets
them only when T3 Code starts the OpenCode server, not on one set by URL. Muse Code and Pi aren't
supported yet.

## MCP tool hooks

An environment can call an MCP tool automatically before the agent sees a prompt or when a thread closes. Add `hooks` alongside `mcpServers` in the environment's settings. Use an enabled server from T3 Code's list. The thread's and project's server switches apply. The server must support MCP 2025-11-25 over stdio or Streamable HTTP. For servers that require OAuth, enable the MCP gateway and sign in first.

Hotbed normally [follows the thread automatically](project-settings.md#hotbed-sessions).
To customize when its hooks run, you can use the standalone Hotbed adapter from a T3 source checkout.
Configuring the adapter replaces automatic management.
Install the checkout's dependencies and make sure the environment can run Node and the Hotbed CLI.
Replace the script path with its absolute path on that machine.

```json
{
  "mcpServers": {
    "hotbed-hooks": {
      "command": "node",
      "args": ["/path/to/t3/apps/server/scripts/hotbed-hooks.ts"]
    }
  },
  "hooks": {
    "TurnStart": [
      { "hooks": [{ "type": "mcp_tool", "server": "hotbed-hooks", "tool": "session_hook" }] }
    ],
    "SessionEnd": [
      { "hooks": [{ "type": "mcp_tool", "server": "hotbed-hooks", "tool": "session_hook" }] }
    ]
  }
}
```

In a Git checkout this starts or reuses the thread's Hotbed session. The first prompt and a resumed session get the Hotbed briefing, including skill and memory summaries. Subsequent turns renew the binding. Ending a managed session stops its commands and releases its workspaces. The adapter leaves manually started sessions open.

| Event          | When it runs                                                 | Optional `matcher` values        |
| -------------- | ------------------------------------------------------------ | -------------------------------- |
| `SessionStart` | Before the first prompt or when reopening a provider session | `startup`, `resume`              |
| `TurnStart`    | Before each prompted turn, after any session start hooks     | `startup`, `resume`, `continue`  |
| `SessionEnd`   | When the thread settles, is archived or is deleted           | `settled`, `archived`, `deleted` |

Place a regular expression such as `"matcher": "startup|resume"` beside the inner `hooks` array. Omit it to match every value. Slash commands and compaction skip start hooks. End handlers should tolerate retries after a server restart.

The tool receives the event as its arguments. Every event has `hook_event_name`, `session_id` (the T3 thread ID) and `cwd`. Start events include `source` and `model`. End events include `reason`. To pass selected fields instead, add an `input` object to the handler, for example `"input": { "thread": "${session_id}" }`. Keep secrets in the server's environment or headers.

Return a JSON object as a single MCP text item or as `structuredContent`. Return `{}` for no action. To add context to the current prompt, return the matching event name and text.

```json
{
  "hookSpecificOutput": {
    "hookEventName": "TurnStart",
    "additionalContext": "The project is using staging data."
  }
}
```

Handlers run in order. Start handlers can stop a turn with `{"continue": false, "stopReason": "Workspace unavailable"}`. Errors and timeouts let the turn proceed by default. Set `"onFailure": "block"` to stop it instead. The default `timeout` is 10 seconds per handler. End hooks cannot prevent cleanup. Remove the hook groups to turn them off.

Hosted VM threads run hooks inside their own environment. Use an MCP server reachable from the VM. Dockyard manages VM snapshots and release independently, even if no hooks are configured.

## Subscribe to MCP events

Ask a thread to discover events on a configured
stdio or HTTP MCP server. The server needs to support polling through the MCP Events
extension. For example, ask “Wake me once when issue 42 closes” or “Watch for new issues
in this repository until I ask you to stop.” The available events and filters depend on
the server.

The thread can finish its turn. The environment checks for events and starts a turn when
one arrives, or queues the notification behind work in progress. Ask the thread to list
its subscriptions, check delivery errors, or stop a subscription. Archiving or settling
the thread pauses delivery. After a restart or pause, catch-up depends on the history
the server keeps.

For a persistent agent, ask to put recurring subscriptions on its identity. When another
unassigned top-level thread in the same environment takes over that identity, it inherits
the subscriptions and their saved positions. Personal subscriptions stay with the original
thread. If the new thread already has an identical personal subscription, remove that
subscription before the handoff to avoid duplicate notifications. Clearing the identity
removes its subscriptions. Forks start without subscriptions.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Only Claude, Codex, OpenCode and GitHub Copilot apply it; other agents have no way to hide one skill, so they
can still use it.

## Per project

Ask an agent to add a server for one project only, or to switch one off there. Select the project
in **Settings → Tools** to see the servers it adds, edit or remove one, or sign in to or out of it. In the
file, `projectSettingsOverrides`, keyed by project id, changes these for one project:

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "linear": { "enabled": false },
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server with a command or URL is added to the project, replacing an environment server of the same
name. One with only `"enabled"` switches an environment server off or on for the project. Under
`disabledSkills`, `true` hides a skill in the project and `false` brings back one the environment
hides.
