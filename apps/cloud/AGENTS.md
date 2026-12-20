# Dockyard 7 (`apps/cloud`)

## Authentication, Organizations & Teams (Forge Abstraction)

- Primary user authentication, organizations, memberships, and teams are backed by a pluggable **Forge** abstraction (`src/lib/forge/`), defaulting to **GitHub** (`FORGE_PROVIDER=github`) with full **GitLab** (`FORGE_PROVIDER=gitlab`) provider support.
- Sign-in uses the standard **OAuth 2.0 Web Application Flow with PKCE S256** (`GET /api/auth/login` -> Forge authorize -> `GET /api/auth/callback` -> sealed `dockyard7_session` cookie). OAuth state and PKCE verifier live in a short-lived encrypted `dockyard7_oauth_state` cookie (10-minute TTL).
- Login and callback always run on the canonical apex origin (`https://<BASE_DOMAIN>` in production, `http://localhost:<port>` in local dev) so one OAuth callback URL covers all `*.d7.semistrict.com` org subdomains.
- Canonical IDs:
  - Users: `gh:<id>` (GitHub) / `gl:<id>` (GitLab) / `usr_dev_<login>` (local dev).
  - Organizations: `gh_org_<id>` / `gh_user_<id>` (GitHub) or `gl_group_<id>` / `gl_user_<id>` (GitLab). Real Forge orgs/groups are listed first, with the user's personal workspace included last.
  - Teams: `gh_team_<id>` (GitHub Teams) / `gl_team_<id>` (GitLab Subgroups).
- Roles map directly from Forge organization membership (`admin` vs `member`, plus `viewer` for local dev), resolved into permissions via `src/lib/permissions.ts`.
- The user's Forge OAuth token is stored AES-256-GCM encrypted in `UserProfileDO` (auto-refreshed on expiry) and automatically powers repo browsing (`GET /api/dockyard/github/repos`, `GET /api/dockyard/forge/repos`), org/team sync (`POST /api/dockyard/orgs/sync`), and in-sandbox git credentials across all orgs.
- Teams are first-class across org directory (`GET /api/dockyard/teams`, `GET /api/dockyard/teams/:teamSlug`), Workstreams (`teamId`, `teamSlug`, `teamName`, optional `?team=` filter), and thread access (`collaboratorTeamIds` granting collaboration rights to all members of a team).
- Optional env-driven waitlist & domain-to-org access policy (`src/lib/access-policy.ts`): controlled strictly by Worker env secrets `WAITLIST_ENABLED`, `WAITLIST_ALLOWED_LOGINS` (app admins with access to mapped orgs plus their live Forge orgs), `WAITLIST_ALLOWED_DOMAINS` (verified email domains allowed past the waitlist), and `WAITLIST_DOMAIN_ORGS` (`domain=org-login` mappings such as `acme.example=acme-org` that place domain-matched members into the shared org). Waitlisted sign-in attempts are stored in `UserRegistryDO` (`waitlist_entries`) and managed by app admins via `/api/dockyard/admin/waitlist`.

## Organization Naming & Subdomain Rule

- **Organization names must always be lowercase and valid DNS labels** (`^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`, no `xn--` prefix, not a reserved subdomain such as `www`, `api`, `app`, `auth`, `login`, `admin`, `preview`, `static`, `assets`, `cdn`, `status`, `mcp`, `oauth`, `d7`, `localhost`).
- Enforce this rule on both the server (`validateOrgDnsName` in `src/lib/org-host.ts` and `OrgRegistryDO`) and the web UI (`DockyardOrgSwitcher`).
- Never generate random org slug suffixes containing `_` or uppercase characters; use lowercase alphanumeric `[a-z0-9]` only.
- Each organization is served as its own distinct Dockyard 7 instance at `https://<org>.<BASE_DOMAIN>` (and `http://<org>.localhost:<port>` in local dev).

## Durable Object Boundaries

- **Per-org (`OrgDO`, key: `orgId`)**: cached Forge org metadata, members/roles/permissions, teams (`org_teams`), projects, git credentials, sandbox backend config, shared threads, pairing links, paired sessions, revoked sessions, and consumed WS tickets.
- **Per-user (`UserProfileDO`, key: `userId`)**: encrypted Forge OAuth tokens, cached Forge org list, active org pointer, user profile metadata, client preferences, and linked relay machines.
- **Per-(org, user) credentials (`OrgMemberDO`, key: `${orgId}:${userId}`)**: AI provider credentials (Claude, Codex, Antigravity) scoped per org.
- **Per-org control plane (`WorkspaceHubDO`, key: `dy7-hub-org-<hash>`)**: WebSocket multiplexer, thread cache, workstreams (with team scoping), thread access (user & team collaborators), live presence, settings, keybindings, scheduled tasks.
- **Per-thread compute (`DurablePiThreadDO`, key: `dy7-pi-<org>-<hash>-<thread>`)**: default for new orgs; DO-native `PiHarness` + `@cloudflare/computer` SQLite VFS + `just-bash` fast path with lazy Cloudflare Container (`dockyard7-pi-vm`) escalation.
- **Per-thread VM (`SandboxVmDO`, key: `dy7-t-<org>-<hash>-<thread>`)**: isolated Cloudflare Container / Hotbed VM running headless `t3` (for Hotbed allowlist orgs or orgs configured for VM backends).
- **Global singletons (`OrgRegistryDO`, `UserRegistryDO`)**: cold path only (Forge `orgId` <-> DNS-safe subdomain slug index, MCP OAuth PKCE codes)—never on steady-state chat or auth validation.
