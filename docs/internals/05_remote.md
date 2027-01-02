# Remote environments

Verify environment identity before sending credentials. Routes and repository matches are hints.
Never downgrade HTTPS or fall back to loopback. Changing the route set revokes PR routing trust.
Reordering preserves it. Keep [identity repair state](../../apps/server/src/environment/ServerEnvironment.ts)
across competing initializers.

## Peer links

- Environments signed into the same Dockyard 7 account discover and connect to each other
  automatically through D7 Cloud using the same T3 Connect relay and DPoP flow as clients
  (`/api/dockyard/desktop-relay-session`, `/v1/environments`, `/v1/client/dpop-token`,
  `/v1/environments/:environmentId/connect`, and `https://m-<id>.<baseDomain>`), without direct
  peer URLs, Tailscale, or pairing codes.
- `MachineDO` and `DockyardMachine` tunnel `/mcp`, `/api/links/thread/*`, and
  `/api/attachments/upload/*` over the same `m-<id>` HTTP tunnel used by T3 Connect clients.
  The target verifies the peer's DPoP-bound T3 Connect session via `EnvironmentAuth` and enforces
  its local `cloudPeerAccess` setting (`full-access` by default, or `off`) capped by `ManagedPolicy`.
- [Peer calls](../../apps/server/src/peer/PeerLinks.ts) intersect `T3-Mode-Limit` with the target's
  `cloudPeerAccess` ceiling. Namespace retry keys by caller because callers share one target session.
- Below Full access, preserve [linkOrigin](../../apps/server/src/mcp/linkOrigin.ts) through forks,
  children and spawns. Only same-origin threads may be changed. No project, settings, schedule
  or link changes. Skip setup and layout commands. Refuse launches requiring a layout.
  Even Full access needs [layout approval](04_environment-auth.md#non-standard-principals).
- Keep thread relay read-only.

## Route traps

- Hosted pairing keeps the secret in the fragment and strips it from history.
- Chromium ignores PAC for loopback. Remote previews need fixed SOCKS5, renderer-issued media
  tickets per connection and no direct fallback. Tunnel loopback only, never link-local.
  Both listeners must verify the local OS user on Linux and macOS. Windows lacks that check.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops only servers it launched.
  Negotiate capabilities across versions. See [updates](07_server-updates.md).

## Dockyard 7 connection

Features between threads that must work while a machine is off, or that span machines or people, live
in the Dockyard 7 Worker rather than in the orchestrator. They have no local fallback: a second
implementation here would have to agree with the Worker about every race.

- **The machine offers abilities, not features.** [`DockyardThreads`](../../apps/server/src/cloud/DockyardThreads.ts)
  delivers a message to a thread, reports what a followed thread is doing, and holds a thread as
  waiting. A new feature should need none of its rules on the machine.
- **Agents reach all of it with one tool, `d7_transact`.** The agent writes a JavaScript function, and
  the organization's Durable Object runs it in a [dynamic Worker](../../apps/cloud/src/transact/sandbox.ts)
  inside one storage transaction: everything it did is saved, or nothing. A new feature is an action in
  [`transact/`](../../apps/cloud/src/transact/api.ts), where its schema is also the declaration agents
  read, so it needs no desktop release.
- **Code works on remote objects.** What a method returns is a record with its fields and, beside them,
  its [methods](../../apps/cloud/src/transact/objects.ts), which are functions of the Durable Object.
  Workers RPC copies the fields, so code can filter a list, and sends a stub of each function. An object
  that is a stub itself would make code await every field. Nothing keeps the copied fields current:
  methods return what is new, and a workstream's items and threads are read by a call of their own.
  Each of those two counts as seen by the thread's watch for its own news only. A merge, or a change
  of the workstream's own fields, still wakes it: code also calls `get()` only to write, and an extra
  wake is better than a lost one.
- **Tests of agents' code need the real runtime.** Node cannot imitate Workers RPC, so
  [`workersRuntime.ts`](../../apps/cloud/src/testing/workersRuntime.ts) runs the Durable Object in
  workerd, for the evals too.
- **The text of code only hints at its organization.** The router reads it to pick one, but code can
  create things in ways no pattern sees. So the router also says what must not be created there, and
  the transaction refuses it.
- **Nothing may leave the Durable Object inside the transaction.** A call to another Durable Object that
  calls back would wait forever for the one that waits for it, and a rollback cannot unsend it. It
  does not restore a field of the object either. Queue both with
  [`AfterCommit`](../../apps/cloud/src/durable-objects/afterCommit.ts).
- **Each action is a savepoint.** Code may catch a refusal and go on, so a refused call leaves
  nothing behind. A failure the code did not handle undoes everything, also one it never awaited.
  Workers RPC reports every call of a chain by itself, and code can only handle the last. So a refusal
  handled at the end of a chain undoes everything too. Nothing tells it from a call never awaited, and
  a guess would save half a change.
- **The old `d7_*` names stay callable.** Machines that have not updated still list them, and voice
  sessions speak them, each as one action.
- **The waiting thread is the authority on its holds.** A hold carries its own deadline and the words
  for it, so the thread is woken even if the Worker never returns. When the two disagree after a
  reconnect, the thread's own list wins and the Worker withdraws.
- **Overdue holds are given time to reconnect first.** A laptop waking from sleep finds every deadline
  passed at once, while the real answer may be waiting in the Worker.
- **Deliveries repeat.** The command ID comes from the delivery ID, so a repeat does nothing.
- **Senders' modes travel with the message.** A thread refuses a question from an agent whose modes are
  narrower than its own, as a peer link would.

### Hotbed integrations

A Bouncer workload proof identifies the calling Hotbed organization.
A separate, revocable D7 workspace grant limits it to the approving administrator’s synced threads in their personal workspace, or their shared and active workstream threads in a team workspace.
The [integration object](../../apps/cloud/src/durable-objects/integration-do.ts) keeps the request key and receipt across machine moves and lost acknowledgements.
The machine checks back with it before dispatch, because the grant or the administrator’s access may have changed while the desktop was offline.
A receipt records acceptance by the desktop queue, not completion of an agent run.
Legacy Hotbed review and memory notices are cancelled in favor of native Dockyard 7 Cloud reviews and memories.
