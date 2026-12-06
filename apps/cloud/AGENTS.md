# Dockyard 7 (`apps/cloud`)

## Authentication, Organizations & RBAC (Bouncer)

- Primary user authentication, organizations, memberships, RBAC roles/permissions, and email invitations are backed by **Bouncer** (`https://bouncer.semistrict.com`) through the `@bouncer/client` SDK (zero client secrets, PKCE S256, ML-DSA-65 client assertions and ID tokens). The `@bouncer` scope resolves from Bouncer's own registry via the root `.npmrc`; on npmjs.org that scope belongs to someone else.
- `origin` is always the canonical apex origin (`https://<BASE_DOMAIN>` in production, `http://localhost:<port>` in local dev, or `BOUNCER_ORIGIN` if overridden) so pairwise user subjects (`usr_...`) and organizations share one unified namespace across all `*.d7.semistrict.com` subdomains. In production it is also the `client_id`. A local-dev `http://localhost` origin is a Bouncer private app: its `client_id` is a `urn:bouncer:private:...` derived from the origin and key (so its pairwise `sub`s differ from production's), and the SDK posts its document to Bouncer instead of Bouncer fetching it.
- The `BOUNCER_ORIGIN_SEED` secret is the app's identity: the SDK derives the ML-DSA-65 origin key and its session-cookie keys from it, publishes the key with the policy in `/.well-known/bouncer.json` (apex origin only), and signs every token request with it. Rotating it signs everyone out.
- Sign-in, callback, logout, and refresh are the SDK's routes under `/api/bouncer` (`/api/auth/*` is T3 Code's own auth API), served by `serveBouncerRoutes`. The SDK's session cookie holds the refresh token and is shared by every org subdomain. Dockyard keeps its own session cookie (org, `sessionId` for pairing, WebSocket tickets, and the workspace hub), opened at `/api/auth/landing` after sign-in, and `server.ts` drops it whenever the SDK's Bouncer session has ended.
- Bouncer never shares raw user emails with Dockyard 7: users are keyed by pairwise `sub` (`usr_...`), org member listings return `user_sub`, and invitation listings return masked `invited_hint`.
- Access control (`BOUNCER_WAITLIST`, `BOUNCER_ADMINS`) and environment roles (`admin`, `developer`, `member`, `viewer`) are the policy sealed into `bouncer.json`; Bouncer reads it only from Dockyard's own origin (or, for a private app, the document the SDK registered). Apps have no allowlist: past the waitlist without approval are only `BOUNCER_ADMINS` and Bouncer's global waitlist bypass, which the Bouncer superadmin keeps for every app. Orgs may also define custom `org-*` roles via Bouncer's REST API.
- Management API calls (orgs, members, roles, invitations) use the SDK's app token and act for the signed-in user with `{ actSub: user.sub }`; Bouncer rejects user access tokens there.
- Org roles come from `listOrgs` memberships mirrored into `OrgDO` (`lib/bouncer-orgs.ts`), not from Bouncer's org-scoped token, so switching orgs only re-seals Dockyard's session and never re-scopes Bouncer's.
- GitHub OAuth is decoupled from user login and is used strictly as an optional per-org repository / git credential integration (`/api/dockyard/github/device/*`, stored in `OrgMemberDO`).

## Organization Naming & Subdomain Rule

- **Organization names must always be lowercase and valid DNS labels** (`^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`, no `xn--` prefix, not a reserved subdomain such as `www`, `api`, `app`, `auth`, `login`, `admin`, `preview`, `static`, `assets`, `cdn`, `status`, `mcp`, `oauth`, `d7`, `localhost`).
- Enforce this rule on both the server (`validateOrgDnsName` in `src/lib/org-host.ts` and `OrgRegistryDO`) and the web UI (`DockyardOrgSwitcher`).
- Never generate random org slug suffixes containing `_` or uppercase characters; use lowercase alphanumeric `[a-z0-9]` only.
- Each organization is served as its own distinct Dockyard 7 instance at `https://<org>.<BASE_DOMAIN>` (and `http://<org>.localhost:<port>` in local dev).

## Durable Object Boundaries

- **Per-org (`OrgDO`, key: `orgId`)**: cached member roles/permissions, projects, git credentials, sandbox backend config, shared threads, pairing links, paired sessions, revoked sessions, and consumed WS tickets.
- **Per-user (`UserProfileDO`, key: `userId` = Bouncer pairwise `sub`)**: encrypted personal provider credentials and GitHub OAuth tokens. No Bouncer tokens.
- **Per-(org, user) credentials (`OrgMemberDO`, key: `${orgId}:${userId}`)**: AI provider credentials and optional GitHub OAuth tokens—never shared across orgs.
- **Per-(org, user) control plane (`WorkspaceHubDO`, key: `dy7-hub-<org>-<user>`)**: WebSocket multiplexer, thread cache, settings, keybindings, scheduled tasks.
- **Per-thread compute (`DurablePiThreadDO`, key: `dy7-pi-<org>-<hash>-<thread>`)**: default for new orgs; DO-native `PiHarness` + `@cloudflare/computer` SQLite VFS + `just-bash` fast path with lazy Cloudflare Container (`dockyard7-pi-vm`) escalation.
- **Per-thread VM (`SandboxVmDO`, key: `dy7-t-<org>-<hash>-<thread>`)**: isolated Cloudflare Container / Hotbed VM running headless `t3` (for Hotbed allowlist orgs or orgs configured for VM backends).
- **Global singletons (`OrgRegistryDO`, `UserRegistryDO`)**: cold path only (Bouncer `org_id` <-> DNS-safe subdomain slug index, MCP OAuth PKCE codes)—never on steady-state chat or auth validation.
