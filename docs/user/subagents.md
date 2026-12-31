# Subagents and delegation

For parallel edits, ask the agent to delegate each task in a separate Git worktree. **Uncommitted edits stay behind.** Without isolation, agents can edit the same files.

- **Same machine**. The worktree starts at the parent thread's commit. Commit any required edits first.
- **[Linked machine](./remote-access.md#link-another-environment)**. The worktree uses the target project's remote default branch when available. If it needs changes from your feature branch, give the agent a patch or a commit it can fetch.

Use `@` to suggest another model. A delegated agent can't exceed the parent's [permissions](./permission-modes.md).

Expand the work duration or tap the mobile agent count. Open a delegated thread to send instructions or approve work. Provider-native agents are read-only here. Message their parent instead.

Stopping the parent also stops delegated work. Finish or cancel it before archiving. Ask the parent to [watch PRs](./source-control.md#linked-pull-requests-and-watching).

## Questions between threads

Ask an agent to check something with another thread, such as "ask the relay thread which port it uses, then update the config".
The asking thread waits for the answer, then continues on its own.

Questions go through Dockyard 7, so the machine must be signed in to it.
The other thread can be on any machine linked to the same account.
If that machine is off, the question waits for it.

The other agent is reminded each time it ends a turn without answering, up to 10 times.
It can also dismiss the question with a reason.
Either way the asking thread hears back: if the other thread is stopped, archived, settled or deleted, or its turn fails, it is told why, and if no answer ever comes it gets the other agent's last message.
A question waits up to 24 hours, or up to 7 days if you ask the agent for longer.
While the other thread waits for your input, the question waits too.

Pressing **Stop** on the asking thread, or settling or archiving it, withdraws its questions.
Subagents can answer questions but not ask them.
