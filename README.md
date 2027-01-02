<p align="center">
  <a href="https://t3.codes">
    <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="T3 Code logo" />
  </a>
</p>

<h1 align="center">T3 Code</h1>

<p align="center">The open-source control plane for coding agents.</p>

<p align="center">
  <a href="https://t3.codes/download"><strong>Download</strong></a> ·
  <a href="https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824">iOS</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.t3tools.t3code">Android</a> ·
  <a href="https://app.t3.codes">Web</a> ·
  <a href="./docs/user/README.md">Docs</a> ·
  <a href="https://discord.gg/jn4EGJjrvv">Discord</a>
</p>

<p align="center">
  <a href="https://t3.codes">
    <img src="./.github/readme/hero.webp" width="100%" alt="T3 Code on desktop with a finished Claude thread, next to the phone app asking to approve a command from Codex" />
  </a>
</p>

T3 Code runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

Use your existing agent subscription or API key. T3 Code is free and open source.

## Differences from upstream T3 Code

This repository is **Dockyard 7** (`semistrict/d7`), an unofficial fork of upstream [T3 Code](https://github.com/pingdotgg/t3code) that merges upstream `main` regularly. The major differences from upstream are:

### Branding, state, and releases

- **Separate app identity and data directory:** Ships as **Dockyard 7** (`com.semistrict.dockyard7`) with the `d7` CLI launcher and `~/.d7` state directory (instead of `t3` and `~/.t3`), so it can run alongside an upstream T3 Code install.
- **One-time migration from T3 Code:** Imports local V2 threads and attachments from `~/.t3/userdata` into `~/.d7/userdata` with automatic database backups ([Move local threads from T3 Code](./docs/user/move-from-t3.md)).
- **Independent nightly releases:** Publishes daily macOS arm64 and Linux (`x64`, `arm64`) prereleases from `semistrict/d7` via `.github/workflows/desktop-nightly.yml`, and fetches server updates from Dockyard 7 releases ([Dockyard 7 nightlies](./docs/operations/03_release.md#dockyard-7-nightlies)).

### Dockyard 7 Cloud, multiplayer, and cloud machines

- **Cloudflare Workers control plane and relay (`apps/cloud`):** Adds a hosted multi-org shell (`<org>.d7.semistrict.com`) built on Durable Objects with GitHub and GitLab OAuth sign-in, waitlist/domain access policies, cross-org account preference sync, offline thread snapshots, and outbound WebSocket machine relays ([apps/cloud/AGENTS.md](./apps/cloud/AGENTS.md)).
- **Automatic account-based peer linking:** Replaces manual P2P URL/pairing-code environment links with automatic discovery and tunneling between environments signed into the same Dockyard 7 account, governed by per-machine `cloudPeerAccess` ([Peer links](./docs/internals/05_remote.md#peer-links)).
- **Multiplayer threads and cross-user forking:** Supports sharing threads with teammates in an organization, `@mentions` with a mentions inbox, queued web prompts when a machine is offline, and forking a teammate's shared thread into a private thread on your own computer ([Fork a teammate's thread](./docs/user/thread-sidebar.md#fork-a-teammates-thread)).
- **Cloud-hosted environments (`apps/cloud-vm`, `apps/cloud-pi`):** Runs threads natively in Durable Objects backed by a Linux VM with git, direct GitHub HTTPS cloning, a 32 GB CladeFS-backed persistent disk, and Pi, without needing a local machine online.

### Workstreams, reviews, memories, and transactional cloud tools

- **Workstreams:** Groups related threads, prioritized/ordered tasks (with blockers, tags, and follow-up task suggestions), checks, notes, and pull requests across people and machines, with optional workstream coordinators, live thread status overviews and recaps, inline PR review panels, and `@workstream` mentions ([Workstreams](./docs/user/workstreams.md)).
- **Native Dockyard 7 code reviews:** Stores project- and PR-scoped code reviews in D7 Cloud with structured request/start/report/finish/triage workflows, interactive finding feedback, and configurable default reviewer settings.
- **Shared memories and cloud projects:** Syncs organization-, project-, and user-scoped memories and cloud project metadata in D7 Cloud, surfaced in Settings and agent context.
- **Single transactional cloud tool (`d7_transact`):** Exposes all Dockyard 7 Cloud state (workstreams, tasks, reviews, memories, projects, and members) through one transactional JavaScript tool executed in a dynamic Worker against the organization's Durable Object, so new cloud methods ship without requiring a desktop release ([Dockyard 7 connection](./docs/internals/05_remote.md#dockyard-7-connection)).

### Agent orchestration, watching, terminals, and hooks

- **Unified watching (`d7_select`):** Consolidates pull request, thread, workstream, background command, Hotbed command, and MCP Event watches into one tool, syncing active watches as durable thread holds with detailed watch cards across clients.
- **Cross-thread questions:** Lets a thread ask another thread (including on another machine on the same account, queuing if offline) and automatically resume when answered or dismissed ([Questions between threads](./docs/user/subagents.md#questions-between-threads)).
- **Autonomous user questions and idle guidance:** `ask_user_question` times out after 3 minutes of inactivity so an agent can record a reversible assumption (`record_question_assumption`) and keep going or keep the question open (`keep_question_open`). Optional idle guidance nudges threads that stop without open PRs, active work, or open questions, and supports queued next-turn messages.
- **Agent terminal control:** Lets agents open, split, write to, read from, clear, and close the thread's terminals, and reports back when you click **Run in terminal** on a code block ([Let an agent use your terminals](./docs/user/terminal.md#let-an-agent-use-your-terminals)).
- **MCP tool hooks and event subscriptions:** Adds `SessionStart`, `TurnStart`, and `SessionEnd` MCP tool hooks alongside `mcpServers`, plus polling subscriptions via the MCP Events extension ([MCP tool hooks](./docs/user/tools.md#mcp-tool-hooks), [Subscribe to MCP events](./docs/user/tools.md#subscribe-to-mcp-events)).

### UI, side panels, voice, and preview tooling

- **Side panels:** Embeds interactive web pages beside a thread—hosted in [Flamingo](https://flamingo.semistrict.com) (with Dockyard 7 as identity issuer) or served locally from your machine (`t3.json` `sidePanels`)—that register agent tools via `document.modelContext.registerTool` and suggest prompts ([Side panels](./docs/user/side-panels.md)).
- **Live Voice Orb:** Adds a real-time conversational voice mode (OpenAI Realtime via worker-proxied credentials and Gemini Live, plus a floating desktop orb overlay) that can summarize workstreams and orchestrate threads by voice.
- **Preview annotations and custom frontend workflow:** Adds element/region picking and voice/text annotations inside the built-in browser preview ([Browser](./docs/user/browser.md)), plus `vp run dev:ui` and `vp run build:ui` for hot-reloading and testing custom UI builds directly inside the desktop app ([Preview UI changes in Dockyard 7](./docs/operations/00_development.md#preview-ui-changes-in-dockyard-7)).
- **Unified rich text and entity chips:** Renders UI text outside conversations through a shared Markdown/chip renderer (`RichText`) so mentions and links to threads, workstreams, tasks, reviews, questions, memories, issues, and PRs render consistently with hover previews ([Text](./docs/internals/10_web-ui.md#text)).

### Hotbed and in-browser Linux (`d7mini`)

- **Hotbed integration:** Manages per-thread Hotbed sessions automatically, shows an inline Hotbed command progress panel with embedded browser views, and supports revocable D7 workspace grants ([Hotbed sessions](./docs/user/project-settings.md#hotbed-sessions)).
- **`d7mini` (`apps/d7mini`):** Runs the Dockyard 7 server on Linux inside a browser tab via `unkernel`/`rekernel` and a Cloudflare Worker network relay, serving the standard `apps/web` client ([d7mini](./docs/operations/06_d7mini.md)).

## Install

### Desktop app

[Download T3 Code](https://t3.codes/download) for macOS, Windows, or Linux. See [package managers, WSL and AppImage](./docs/user/install.md#desktop-app).

### Command line

This installs the `t3` command. Run `t3` to start the server and open the web app.

```bash
curl -fsSL https://t3.codes/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://t3.codes/install.ps1 | iex
```

To try it once without an install, run `npx t3@latest`.

### Phone

Get the app from the [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code). Then follow [remote access](./docs/user/remote-access.md) to connect it to your computer.

### Sign in to an agent

On the machine with your code, choose **Set up** on the Welcome page or open [Settings → Providers](./docs/user/install.md#providers). Sign in to one agent, open a folder and start a [new thread](./docs/user/thread-sidebar.md).

## Documentation

[All user guides](./docs/user/README.md#documentation-index) · [Permissions](./docs/user/permission-modes.md) · [Source control](./docs/user/source-control.md) · [Outside agents](./docs/user/outside-agents.md) · [FAQ](./docs/user/faq.md) · [Contributor docs](./docs/README.md#working-on-t3-code)

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/pingdotgg/t3code/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.
- Get help in [Discord](https://discord.gg/jn4EGJjrvv).

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on T3 Code's source code:

- **Use your own branding.** Replace the T3 Code name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the T3 Code name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by T3 Tools, Inc.

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of T3 Code when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
