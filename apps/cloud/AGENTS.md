# Dockyard 7 (`apps/cloud`)

## Authentication, Organizations & RBAC (Bouncer)

- Primary user authentication, organizations, memberships, RBAC roles/permissions, and email invitations are backed by **Bouncer** (`https://bouncer.semistrict.com`) through the `@bouncer/client` SDK (zero client secrets, PKCE S256, ML-DSA-65 client assertions and ID tokens). The `@bouncer` scope resolves from Bouncer's own registry via the root `.npmrc`; on npmjs.org that scope belongs to someone else.
- `client_id` / `origin` is always the canonical apex origin (`https://<BASE_DOMAIN>` in production, `http://localhost:<port>` in local dev, or `BOUNCER_ORIGIN` if overridden) so pairwise user subjects (`usr_...`) and organizations share one unified namespace across all `*.d7.semistrict.com` subdomains.
- The `BOUNCER_ORIGIN_SEED` secret is the app's identity: the SDK derives the ML-DSA-65 origin key from it, publishes it with the policy in `/.well-known/bouncer.json` (apex origin only), and signs every token request with it. Without it no Bouncer client can be built. A local-dev `http://localhost` origin only works against a Bouncer in `DEV_MODE`.
- Bouncer never shares raw user emails with Dockyard 7: users are keyed by pairwise `sub` (`usr_...`), org member listings return `user_sub`, and invitation listings return masked `invited_hint`.
- Access control (`BOUNCER_WAITLIST`, `BOUNCER_ADMINS`) and environment roles (`admin`, `developer`, `member`, `viewer`) are the policy sealed into `bouncer.json`; Bouncer reads it only from Dockyard's own origin. Orgs may also define custom `org-*` roles via Bouncer's REST API.
- Management API calls (orgs, members, roles, invitations) use the SDK's app token and act for the signed-in user with `{ actSub: user.sub }`; Bouncer rejects user access tokens there. Stored user tokens are only for refresh (org switching) and revocation.
- Switching organizations uses Bouncer's rotating refresh-token org switching (`POST /oauth/token` with `grant_type=refresh_token` + `organization_id`), serialized per user inside `UserProfileDO`.
- GitHub OAuth is decoupled from user login and is used strictly as an optional per-org repository / git credential integration (`/api/dockyard/github/device/*`, stored in `OrgMemberDO`).

## Organization Naming & Subdomain Rule

- **Organization names must always be lowercase and valid DNS labels** (`^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`, no `xn--` prefix, not a reserved subdomain such as `www`, `api`, `app`, `auth`, `login`, `admin`, `preview`, `static`, `assets`, `cdn`, `status`, `mcp`, `oauth`, `d7`, `localhost`).
- Enforce this rule on both the server (`validateOrgDnsName` in `src/lib/org-host.ts` and `OrgRegistryDO`) and the web UI (`DockyardOrgSwitcher`).
- Never generate random org slug suffixes containing `_` or uppercase characters; use lowercase alphanumeric `[a-z0-9]` only.
- Each organization is served as its own distinct Dockyard 7 instance at `https://<org>.<BASE_DOMAIN>` (and `http://<org>.localhost:<port>` in local dev).

## Durable Object Boundaries

- **Per-org (`OrgDO`, key: `orgId`)**: cached member roles/permissions, projects, git credentials, sandbox backend config, shared threads, pairing links, paired sessions, revoked sessions, and consumed WS tickets.
- **Per-user (`UserProfileDO`, key: `userId` = Bouncer pairwise `sub`)**: encrypted Bouncer OAuth access/refresh tokens with serialized single-use refresh token rotation.
- **Per-(org, user) credentials (`OrgMemberDO`, key: `${orgId}:${userId}`)**: AI provider credentials and optional GitHub OAuth tokens—never shared across orgs.
- **Per-(org, user) control plane (`WorkspaceHubDO`, key: `dy7-hub-<org>-<user>`)**: WebSocket multiplexer, thread cache, settings, keybindings, scheduled tasks.
- **Per-thread compute (`DurablePiThreadDO`, key: `dy7-pi-<org>-<hash>-<thread>`)**: default for new orgs; DO-native `PiHarness` + `@cloudflare/computer` SQLite VFS + `just-bash` fast path with lazy Cloudflare Container (`dockyard7-pi-vm`) escalation.
- **Per-thread VM (`SandboxVmDO`, key: `dy7-t-<org>-<hash>-<thread>`)**: isolated Cloudflare Container / Hotbed VM running headless `t3` (for Hotbed allowlist orgs or orgs configured for VM backends).
- **Global singletons (`OrgRegistryDO`, `UserRegistryDO`)**: cold path only (Bouncer `org_id` <-> DNS-safe subdomain slug index, MCP OAuth PKCE codes)—never on steady-state chat or auth validation.
