# Workstreams

A Dockyard 7 workstream collects the threads, tasks, checks, and notes of one piece of work and shares them with the people in it. Agents can use workstreams once your machine is linked to Dockyard 7.

## Threads that start other threads

When an agent starts a new thread, that thread joins the workstream its own thread is active in. If its thread has none, Dockyard 7 makes one for both and names it after their common work.

Everyone in a workstream can open its threads, and your organization can see its title. To keep a new thread out, say that it is unrelated: "Start a separate, unrelated thread to…".

Subagents and workflow steps never join on their own. They belong to the thread that runs them.

When a new thread starts work, D7 wakes the thread that launched it for questions, failures and results. That lets it combine answers from different projects and bring you the next steps. Say “no follow-up” to skip these updates.

## Watch a workstream

Ask any thread to “watch the Checkout workstream and tell me when a design decision needs me.” It can watch without joining or sharing its own conversation. It sees the current work first, then wakes for changes to notes, tasks, checks, people, linked threads and pull requests. It can only see results from threads you can open.

Ask the same thread to “stop watching Checkout” to end its watch and pending launch follow-ups. Other watchers keep their subscriptions.

## What threads know about each other

A thread in a workstream is told its goal, its open tasks and notes, and which other threads work in it, with their branch and status. Unless it is watching or expecting a result, it hears about changes when you next send it a message. A thread only learns about threads that its owner can open.

## See where the work is at

The workstream page starts with every linked thread, grouped by what needs you, what is blocked, what is in progress, and what is done. Each row shows the state of the thread (such as Working, Question, Needs approval or Usage limit), how long it has been in it, the line that matters most now, its steps, and its pull requests.

Click a row to open it in place. You see what the thread asks, its last message, what you last asked it, what it finished and plans next, what it waits on, and its branch, model and changes. The arrow at the end of the row opens the thread itself.

Your machine sends these details to Dockyard 7 while the thread works. When the machine is offline, you see what it sent last. Your text generation model writes what a thread finished and plans next when a turn ends. Below the threads are the pull requests of all of them, with their review state and checks.

To get the same summary elsewhere:

- Ask any thread or Orb to "catch me up" or "where is the checkout work at?"
- Choose **Copy as handoff** to give it to a teammate or another agent.

You see only threads you can open. Others appear as "Private thread", without their messages, pull requests or anything else about them.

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
