# MCP servers and skills

In **Settings → Tools**, select the environment and **All projects**. Choose **Add server** for a new configuration or **Found in your agents → Add** to copy an existing one. Both apply to the whole environment. For [one project](#per-project), ask an agent to add the server there.

Mark credentials **Secret**. Supply keys and sign in again on each host. To connect another app to T3 Code see [Outside agents](./outside-agents.md).

Command servers normally start on demand. Enable **Start with every session** for file watchers or ports. Codex picks up changes on the next message after background work finishes. For stale tools or startup failures run **Restart agent session** in the command palette.

## MCP servers

To edit `~/.t3/userdata/settings.json` on the host, use lowercase names starting with a letter, up to 48 letters, digits, underscores or hyphens. Names `t3-code` and `t3-code-direct` are reserved. Use variable references for secrets. Invalid JSON can reset behavior to defaults until fixed.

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

A missing host variable skips the server. Check the server log and [service environment](./background-service.md#configure-the-service-environment). Preserve `"valueRedacted": true` entries and set secrets again after renaming. To disable a server use `"enabled": false`.

For OAuth choose **Sign in** and finish in the browser. If registration is required, enter **OAuth client** in Settings. For sign-in managed by an individual agent, leave the server in that agent's own config.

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

Select a project in **Settings → Tools** to edit, remove or sign in to its existing servers. To add a server manually, use the project ID under `projectSettingsOverrides` in `settings.json`.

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
