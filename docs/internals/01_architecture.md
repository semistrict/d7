# Architecture

Run work on the environment that owns it, even when desktop bundles a local server.
Never redirect a settings write to another host. **All environments** edits currently
connected hosts once.

Dockyard browser sessions sync portable preferences through the account's Lunora shard, across
organizations. Device choices and pending edits stay in local storage. A linked machine has no
access to account preferences. Environment defaults and project overrides live on their owning server.
An unavailable settings target must never fall back to another environment.

## Durable intent and side effects

- Acknowledgement means [intent committed](../../apps/server/src/orchestration-v2/EventSink.ts).
  Commit events, projections, receipts and outbox together. Notify after commit.
  Keep I/O outside decisions except short local checks needed to accept a command.
- [Workers](../../apps/server/src/orchestration-v2/EffectWorker.ts) preserve per-thread ordering
  across lanes. A hung provider must not block Stop or cleanup. Retire lost-process effects on restart.
- The bounded log cannot rebuild projections. Preserve them and keep old events decodable across upgrades.
  [Step retention](../../apps/server/src/orchestration-v2/StepRetention.ts) can remove steps and
  execution nodes silently. Persist lasting output in messages, attachments or `inline_work_output`.

## Turn completion and checkpoints

Provider duration and activity end with the provider turn. Until its checkpoint commits,
readers show capture pending and commands wait behind it. Keep checkpoints off the user's branch.
Reject unsupported conversation rollback before touching files. Only the server decides settlement.

## Desktop process isolation

Isolate potentially blocking native calls in workers or children with deadlines.
Load native modules dynamically in Electron main. Only launch-critical work belongs before the first window.

## Files of cloud threads

A cloud machine has one Linux machine, the root, with every project checked out. A thread with a
worktree has [a Linux machine of its own](../../apps/cloud/src/lib/cloud-thread-workspaces.ts), whose
disk is a fork of the root's. Its `worktreePath` tells which machine a path is in, so clients need to
know nothing of this. Threads without one, such as those of a project without a repository, share the root.

- A fork reads what it did not change from the root's disk. Never destroy the root before its forks.
- The disk may be forked at any moment, so scripts that run in a fork must expect git's stale locks.
- Whether a checkout has work in it is asked of git, never of our records: on the root's disk right before
  changing it, and in a fork while it is a spare one.
- The guest cannot push yet, so a thread's disk can be the only copy of its work. A week after the thread
  was deleted its machine goes, but with such work only when the cloud machine is unlinked.
- A running kernel keeps its Durable Object awake. Machines stop when nobody uses them and nothing runs.
