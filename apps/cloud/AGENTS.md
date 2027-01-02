# Dockyard 7 (`apps/cloud`)

Dockyard 7 on Cloudflare Workers is a hosted web/mobile shell and relay control plane for threads running on users' real machines—it does **not** run threads, containers, or sandboxes inside Cloudflare.

## Authentication, Organizations & Teams (Forge Abstraction)

- Primary user authentication, organizations, memberships, and teams are backed by a pluggable **Forge** abstraction (`src/lib/forge/`), defaulting to **GitHub** (`FORGE_PROVIDER=github`) with full **GitLab** (`FORGE_PROVIDER=gitlab`) provider support.
- Sign-in uses the standard **OAuth 2.0 Web Application Flow with PKCE S256** (`GET /api/auth/login` -> Forge authorize -> `GET /api/auth/callback` -> sealed `dockyard7_session` cookie). OAuth state and PKCE verifier live in a short-lived encrypted `dockyard7_oauth_state` cookie (10-minute TTL).
- Login and callback always run on the canonical apex origin (`https://<BASE_DOMAIN>` in production, `http://localhost:<port>` in local dev) so one OAuth callback URL covers all `*.d7.semistrict.com` org subdomains.
- Canonical IDs:
  - Users: `gh:<id>` (GitHub) / `gl:<id>` (GitLab) / `usr_dev_<login>` (local dev).
  - Organizations: `gh_org_<id>` / `gh_user_<id>` (GitHub) or `gl_group_<id>` / `gl_user_<id>` (GitLab). Real Forge orgs/groups are listed first, with the user's personal workspace included last.
  - Teams: `gh_team_<id>` (GitHub Teams) / `gl_team_<id>` (GitLab Subgroups).
- Roles map directly from Forge organization membership (`admin` vs `member`, plus `viewer` for local dev), resolved into permissions via `src/lib/permissions.ts`.
- Env-driven waitlist & domain-to-org access policy (`src/lib/access-policy.ts`): controlled by Worker env vars `WAITLIST_ENABLED`, `WAITLIST_ALLOWED_LOGINS`, and `WAITLIST_ALLOWED_DOMAINS` (configured in `cloudflare.config.ts`) plus optional secret `WAITLIST_DOMAIN_ORGS`. When enabled, new user signups are blocked unless the account matches an allowed login, a verified allowed email domain, or an approved waitlist entry; existing non-revoked accounts can continue signing in. Waitlisted sign-in attempts are stored in `UserRegistryDO` (`waitlist_entries`) and managed by app admins via `/api/dockyard/admin/waitlist`.

## Identity for Flamingo

- Side panels show Flamingo pages with no login of their own: Flamingo trusts this Worker as an identity issuer (`src/lib/flamingo-identity.ts`, keys at `/.well-known/jwks.json`).
- Flamingo derives its user and organization ids from the issuer's origin and our `userId` / `orgId`. Changing the apex origin or the form of those ids orphans every page people made.
- The other kind of side panel, a page served on the owner's machine, passes through `MachineDO` for teammates. It is someone else's page on our origin, so its responses always carry the `sandbox` policy and only allowlisted headers. Whether a viewer may write is decided on the owner's machine.
- The signing key is derived from `SESSION_SECRET`, so rotating that also rotates this key.

## The orb's OpenAI key

- Every linked machine's orb runs on this Worker's `OPENAI_API_KEY` (`src/http/orb-routes.ts`), in every organization. The key must never be sent to a machine or a page: whoever has it could read it, and we pay for what it is used for.
- A page with no machine connected starts its call here itself, so the orb never depends on someone's computer being on. The Worker writes that call's instructions and tools; projects, threads and the orb's long-term memory live on machines, so it has none of them.
- A machine chooses the orb's instructions and tools, so treat them as untrusted. The Worker decides the models, OpenAI's own tools, and what the page may send (`packages/shared/src/orbOpenAi.ts`).
- Without the secret, machines fall back to their own saved key.

## Organization Naming & Subdomain Rule

- **Organization names must always be lowercase and valid DNS labels** (`^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`, no `xn--` prefix, not a reserved subdomain such as `www`, `api`, `app`, `auth`, `login`, `admin`, `preview`, `static`, `assets`, `cdn`, `status`, `mcp`, `oauth`, `d7`, `localhost`).
- Enforce this rule on both the server (`validateOrgDnsName` in `src/lib/org-host.ts` and `OrgRegistryDO`) and the web UI (`DockyardOrgSwitcher`).
- Never generate random org slug suffixes containing `_` or uppercase characters; use lowercase alphanumeric `[a-z0-9]` only.
- Each organization is served as its own distinct Dockyard 7 instance at `https://<org>.<BASE_DOMAIN>` (and `http://<org>.localhost:<port>` in local dev).

## Features between threads

- What must work while a machine is off, or involves several machines or people, lives here. What needs files, processes or the model session lives on the machine. There is no local fallback for the first kind.
- `src/threads/MachineLink.ts` is the general half: it keeps messages for a machine until the machine confirms them, and follows what a thread is doing. It knows no feature. The wire is `packages/contracts/src/dockyardProtocol.ts`; the machine's side is `apps/server/src/cloud/DockyardThreads.ts`.
- `src/threads/Questions.ts` is the first feature. The asked machine's object decides how a question ends. The asking machine's object keeps the wait until its machine has confirmed the outcome. They tell each other through `question_news`, which is retried, so either may be told twice.
- `src/threads/WebPrompts.ts` keeps what an owner sends from the web until their machine takes it. A connected machine takes a prompt at once, so the sender only sees it as queued when that fails. `collab-prompt` over `/_d7/host` is the old way in, kept for machines that have never said `hello`.
- `src/threads/WorkstreamThreads.ts` passes what a machine says of a workstream's threads (status, pull requests, recap) to `OrgDO`. The machine writes the recap, because only it has the conversation. `OrgDO` holds every report and decides per viewer what they get: a title, branch, pull request or recap of a thread someone cannot open must not reach them in a page, a live event, a catch-up or another thread's context.
- `src/threads/WorkstreamOverviews.ts` adds what the uploads of those threads say (state, last message, steps). News comes at once and uploads come seconds later, so the reported status wins: `threadOverviewOf` drops facts that belong to another state. Only a request with `overviews=1`, which the web page sends, gets these overviews: they would fill an agent's context, and an agent's request cannot be told apart otherwise. `src/threads/cloudThreadReports.ts` does both for cloud-hosted threads, which have no uploads.
- A waiting thread's machine is the authority on whether it still waits. It ends an expired wait itself, so a thread never waits on this Worker being up.
- The Worker deploys before machines update. Keep accepting what older machines send, and send nothing new to a machine whose `hello` shows an older protocol.
- `MachineDO` has one alarm. Anything that changes when it should next wake calls `wakeChanged()`.

## Durable Object Boundaries

- **Per-org (`OrgDO`, key: `orgId`)**: cached Forge org metadata, members/roles/permissions, teams (`org_teams`), and revoked sessions.
- **Per-user (`UserProfileDO`, key: `userId`)**: encrypted Forge OAuth tokens, cached Forge org list, active org pointer, user profile metadata, synced client preferences, and linked relay machines.
- **Per-machine (`MachineDO`, key: `machineId`)**: outbound WebSocket tunnel (`/_d7/host`) from a real T3 Code server on a user's machine, per-machine relay proxy (`m-<id>.<BASE_DOMAIN>`), DPoP credential issuance, synced offline shell snapshot, and lightweight per-thread revision metadata. Also the threads connection (`/_d7/threads`) and what is built on it, below.
- **Per-thread (`ThreadDO`, key: `${machineId}:${threadId}`)**: sharded per-thread SQLite storage for synced thread snapshots (up to 32 MiB per thread, avoiding `MachineDO`'s shared quota) and offline handoff departure records. Keeps zero server/Effect dependencies so Worker startup stays lean; `MachineDO` remains the revision index so shell syncs and listing never wake `ThreadDO`s.
- **Global singletons (`OrgRegistryDO`, `UserRegistryDO`)**: cold path only (Forge `orgId` <-> DNS-safe subdomain slug index, waitlist entries).
