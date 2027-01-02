# Cloud tools

Measures whether agents do Dockyard 7 cloud work with fewer turns and tokens, and as correctly, with
the one tool `d7_transact` as with the 45 tools it replaced. Run it when the tool's description, its
API or what its methods return changes.

Each sample gives an agent one request and one of the two tool sets, in a fresh, made-up company. The
company is the cloud's real Durable Object in the real Workers runtime, so the tools really change it.
The grader compares everything in it before and after: the run passes only if exactly what was asked
changed, and the reply says what it must.

## Run

```sh
cd evals
pnpm cloud-tools --out runs/first --case bulk-update --samples 1
pnpm cloud-tools --out runs/full
pnpm cloud-tools --out runs/new-text --tools transact --baseline runs/full/results.ndjson
```

- It runs in the installed `claude` CLI, on the account it is signed in to. Samples count toward the
  plan's limits, and the summary shows what they would have cost at API prices: about $3 for a full
  run of 60, which takes two minutes.
- Flags: `--model <id>` (default `claude-sonnet-5-6`), `--effort <level>` (default `medium`),
  `--case <id>` and `--tools specialized|transact` (both repeatable), `--samples <n>` (default 3),
  `--concurrency <n>` (default 4).
- `--loading search` (default) hides the tools behind Claude Code's ToolSearch, as in a T3 thread.
  `--loading upfront` gives the agent every definition at once, as agents without tool search get them.
- `--baseline <results.ndjson>` takes the arm this run leaves out from an earlier run.
- `summary.md` has the comparison and every problem. Each sample's calls and reply are in
  `<case>.<tools>.<sample>.json`.

## What is and is not compared

- `specialized-tools.json` holds the old definitions as agents saw them at commit `dfa62abc867`. It is
  the one copy in the evals, because their source is gone. Do not edit it.
- Both sets run the same code in the cloud. The old tools answered a few writes with more than they
  do here (the whole workstream beside the changed item), which favors them slightly.
- Neither set gets T3's own instructions about Dockyard 7, which name only the current tool.
- The request says that Dockyard 7 is where the team's work is. Whether an agent thinks of looking
  there is for the `workstreams` cases of [mcp-tool-use](../mcp-tool-use/).
- Everything runs on this machine, so a run says nothing about the time a call takes over the network.

## Add a case

Add an entry to `cases.ts`: the request as a person would give it, `change` with what it must do to
the company, `answer` with what the reply must say, and `solution`, a right answer as code.
`run.test.ts` requires the solution to pass and doing nothing to fail. Keep the controls, where one
small call is the whole job: they catch a tool that only pays off on large ones.
