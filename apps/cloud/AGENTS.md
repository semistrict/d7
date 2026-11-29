# Dockyard 7 (`apps/cloud`)

## Organization Naming & Subdomain Rule

- **Organization names must always be lowercase and valid DNS labels** (`^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`, no `xn--` prefix, not a reserved subdomain such as `www`, `api`, `app`, `auth`, `login`, `admin`, `preview`, `static`, `assets`, `cdn`, `status`, `mcp`, `oauth`, `d7`, `localhost`).
- Enforce this rule on both the server (`validateOrgDnsName` in `src/lib/org-host.ts` and `OrgRegistryDO.createOrg`) and the web UI (`DockyardOrgSwitcher`).
- Never generate random org slug suffixes containing `_` or uppercase characters; use lowercase alphanumeric `[a-z0-9]` only.
- Each organization is served as its own distinct Dockyard 7 instance at `https://<org>.<BASE_DOMAIN>` (and `http://<org>.localhost:<port>` in local dev).

## Durable Object Boundaries

- **Per-org (`OrgDO`, key: `orgId`)**: members, projects, git credentials, shared threads, pairing links, paired sessions, revoked sessions, and consumed WS tickets.
- **Per-(org, user) credentials (`OrgMemberDO`, key: `${orgId}:${userId}`)**: AI provider credentials and GitHub OAuth tokens—never shared across orgs.
- **Per-(org, user) control plane (`WorkspaceHubDO`, key: `dy7-hub-<org>-<user>`)**: WebSocket multiplexer, thread cache, settings, keybindings, scheduled tasks.
- **Per-thread compute (`SandboxVmDO`, key: `dy7-t-<org>-<hash>-<thread>`)**: isolated Cloudflare Container running headless `t3`.
- **Global singletons (`UserRegistryDO`, `OrgRegistryDO`)**: cold path only (GitHub login, org creation/lookup, invite codes)—never on steady-state chat or auth validation.
