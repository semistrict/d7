# Workstreams

A Dockyard 7 workstream collects the threads, tasks, checks, and notes of one piece of work and shares them with the people in it. Agents can use workstreams once your machine is linked to Dockyard 7.

## Threads that start other threads

When an agent starts a new thread, that thread joins the workstream its own thread is active in. If its thread has none, Dockyard 7 makes one for both and names it after their common work.

Everyone in a workstream can open its threads, and your organization can see its title. To keep a new thread out, say that it is unrelated: "Start a separate, unrelated thread to…".

Subagents and workflow steps never join on their own. They belong to the thread that runs them.

## What threads know about each other

A thread in a workstream is told its goal, its open tasks and notes, and which other threads work in it, with their branch and status. It hears about changes when you next send it a message. A thread only learns about threads that its owner can open.

## See where the work is at

The workstream page starts with a summary of what needs you, what is blocked, what is in progress, and what is done. Each thread adds its own lines when it finishes a turn. Your text generation model writes them. Below it are the pull requests of all linked threads, with their review state and checks.

To get the same summary elsewhere:

- Ask any thread or Orb to "catch me up" or "where is the checkout work at?"
- Choose **Copy as handoff** to give it to a teammate or another agent.

You see only threads you can open. Others appear as "Private thread", and their pull requests and summary lines are left out.

## Merge duplicates

Open the workstream you want to keep, choose **Merge another workstream into this one** from its menu, and pick the duplicate. Its tasks, checks, notes, threads, and people move over, and the duplicate is deleted. If its goal was different, the goal is kept as a note.

Everyone in either workstream can then open all threads of both, and you can't undo a merge. You need access to every thread in both workstreams to merge them.

## Ask an agent to organize

Any thread can do everything you can do with workstreams. For example:

- "Organize my open threads into workstreams."
- "Move this thread and the two checkout threads into a workstream called Checkout reliability."
- "Take this thread out of its workstream."
- "Mark the canary task done and claim the next one."
- "Archive the workstreams that are finished."
- "Merge Reliable checkout into Checkout reliability."

Orb can do the same by voice.

Deleting a workstream removes its tasks, checks, and notes for everyone; its threads stay. Archive it instead to keep the history. People who were given access to a thread through a workstream keep it after the thread leaves.
