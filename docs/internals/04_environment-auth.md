# Environment authentication

[The environment](../../SECURITY.md) owns authorization. Neither a [relay](06_t3-connect.md)
login nor a socket handshake authorizes an RPC. Check each method in
[RpcAuthorization](../../apps/server/src/auth/RpcAuthorization.ts).

## Scoped sessions and delegation

- Exchange can only narrow grants. Ignore retired scopes, reject empty results before consuming
  a link and never expand stored grants on upgrade. Preserve legacy scopes alongside exact permissions.
- Issuing credentials requires `access:write` **and every delegated scope**, including guest reads.
  Revocation and Connect device approval need only `access:write`. Execution scopes already confer
  OS-user authority. Return raw credentials only on creation.
- Device keys group listings across environments but prove nothing about another host.
  Revoke only on confirmed hosts, covering all sessions bound to that key there.
- Invalid DPoP proofs never fall back to bearer. Keep RPC tickets proof-bound. Never put
  long-lived credentials in URLs. Only send upgrade headers on verified direct routes when
  pending connections can be cancelled on network change. Start ticket fallback concurrently.
  Plain pairings renew in place. CLI and Connect sessions cannot self-renew.
- Saving or using a secret reference requires `providers:manage` in addition to the method grant.
  Hide the picker without it. Plain typed answers need only the method grant.
- Saving project scripts requires both `settings:write` and
  `orchestration:operate` on every path. Keep gate scripts out of MCP scheduling.

## Non-standard principals

- [Guest shares](../../apps/server/src/guest/GuestShareService.ts) never authorize sessions, RPC,
  sockets or MCP. Require the active share and a hostname still served by Connect.
  Closing, replacing or archiving invalidates every token.
- [Outside MCP](../../apps/server/src/auth/McpOAuth.ts) uses PKCE and stateless registration.
  Reject this audience outside `/mcp` except dedicated [peer routes](05_remote.md#peer-links).
  Declare [tool access](../../apps/server/src/mcp/McpToolAccess.ts) and enforce thread-only access
  in handlers. Workflows choose their own modes, so mutations and webhook paths require the
  highest mode allowed here. Narrower callers may read runs.
- Local MCP credentials belong to one current provider session. Worktrees share discovery files.
  Never write credentials, arguments or environment settings there.
- [Layout commands](../../apps/server/src/workspace/TaskFolders.ts) require human approval of
  exact text per project via a `terminal:operate` client. Recheck caller, policy, file and approval
  after waiting. Never run cleanup for a refused creation. Below Full access, agents get neither
  layout nor setup scripts. Missing threads and modes above the administrative ceiling fail closed.
- Below Full access keep Git hooks disabled throughout PR creation except for a human-approved
  push. Cover configured and file hooks, including known shim inputs. Recheck the digest immediately
  before push. Ask again on changes and fail on unreadable inputs. Isolate approved launchers outside
  checkouts and verify executability where supported. Approval covers named inputs only.
- [Elicitation](../../apps/server/src/mcp/McpClientInput.ts) can restart a sessionless tool.
  Consume the reply before side effects. Decline or cancellation always stops the push.
  Where the app asks the person, require their recorded one-use answer for that exact request
  and state. Never accept an adapter's substitute. Without elicitation keep hooks off.

- **Dockyard 7 vouches for people to Flamingo.** A [side panel's](../user/side-panels.md) page asks
  who is looking, and [Dockyard 7](../../apps/cloud/src/http/flamingo-routes.ts) answers with a
  short-lived signed statement for one workspace. This server passes the question on as the machine's
  owner, so [`dockyardProxy`](../../apps/server/src/cloud/dockyardProxy.ts) does it only for sessions
  that prove the owner. Scopes do not: a paired guest can hold every one of them. Agents act as the
  owner through [`FlamingoClient`](../../apps/server/src/cloud/FlamingoClient.ts), whose tokens stay
  in this server. The statement for agents reaches more than a panel's, so no client can request it.
- **A local side panel runs only a command a person saw.** Commands from `t3.json` or an agent run
  as the server's OS user, so each starts only after a client session holding `terminal:operate`
  approved the digest of its exact command, folder, and environment
  ([`SidePanelApprovals`](../../apps/server/src/sidePanels/SidePanelApprovals.ts)). No MCP tool can
  approve. The approval covers the command, not the files it runs: an agent that may edit those
  files may already run commands.
- **A side panel's page is untrusted, and its address is its credential.** The page is served from
  this server's origin, so it is confined to an opaque origin by its own response headers, not only
  by the frame around it: anything that forwards a page must keep
  [that policy](../../apps/server/src/sidePanels/sidePanelPageScript.ts). A sandboxed page sends no
  cookies, so the path holds a random grant tied to the session, the process run, and what the
  viewer may do. Request logs leave the path out.
- **Teammates only view a local side panel.** Their grant refuses every method but `GET` and `HEAD`
  and drops what they send over a WebSocket. That is the boundary; blocking clicks in the page is
  only courtesy. A page whose `GET` has effects still has them for a viewer.
- **Terminals are outside the provider's sandbox, so only an agent in Auto or Full access controls
  them.** A thread's terminals run as the server's OS user. Allowing Auto is a deliberate trade:
  adapters that pre-approve T3's own tools, such as Claude's, send no terminal command to the
  provider's automatic review. Agents reach only their own thread's, list and read them in any mode,
  and open, type in, clear or close them from Auto up, outside plan mode, within the administrator's
  `maxRuntimeMode`, and never for work a link below Full access started. The rule is checked again as
  input reaches the shell, because a call can wait minutes for one.

### Desktop frontend selection

Only the [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) may grant bridge access
to a new source. Pin a canonical folder or origin plus worktree key. A port can change hands.
[Verify fresh proofs](../../apps/desktop/src/electron/FrontendServer.ts) for connections and assets.
Keep signing keys outside the served tree. The renderer may restore the bundled frontend.

### Reusable dev credential

The [dev token](../operations/00_development.md#reusable-dev-credential) grants admin access on
web dev servers only. Keep signing and revocation independent per host. Never fall back to it
after another credential fails.

## The environment is the filesystem boundary

`filesystem:read` covers the OS user's readable files. [Writes](../../apps/server/src/workspace/WorkspaceFileSystem.ts)
must stay under the workspace root after resolving symlinks.

[Signed assets](../../apps/server/src/assets/AssetAccess.ts) remain valid until expiry after revocation.
Recheck canonical file identity on serve. Only workspace HTML may load additional files beneath
its folder. Exclude hidden paths and links escaping the folder.
