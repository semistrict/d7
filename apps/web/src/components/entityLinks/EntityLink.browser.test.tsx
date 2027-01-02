import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueDetail } from "@t3tools/contracts/issue";
import type { PullRequestPreview } from "@t3tools/contracts/pullRequest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { issueEnvironment } from "~/state/issues";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { render } from "../../../test/render";
import type { WorkstreamItemRecord, WorkstreamSummary } from "../cloud/multiplayer/multiplayerApi";
import {
  applyWorkstreamItemUpserted,
  applyWorkstreamUpserted,
  resetMultiplayerLiveStoreForTests,
} from "../cloud/multiplayer/multiplayerLiveStore";
import { Badge } from "../ui/badge";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { EntityLink } from "./EntityLink";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");
const prUrl = "https://github.com/semistrict/cladefs/pull/542";
const issueUrl = "https://github.com/semistrict/cladefs/issues/99";

const prTarget = {
  environmentId,
  input: {
    projectId,
    host: "github.com",
    repository: "semistrict/cladefs",
    number: 542,
  },
} as const;

const issueTarget = {
  environmentId,
  input: {
    projectId,
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "semistrict/cladefs",
    key: "99",
  },
} as const;

const prPreview: PullRequestPreview = {
  projectId,
  repository: "semistrict/cladefs",
  number: 542,
  title: "cladefsd: SyncCell and MakeVersion wait for a guest's answered fsyncs",
  url: prUrl,
  author: { login: "semistrict", name: "Ramon", avatarUrl: null },
  state: "open",
  isDraft: false,
  createdAt: "2026-12-31T10:00:00Z",
};

const issueDetail = {
  tracker: "github",
  projectId,
  scope: "semistrict/cladefs",
  key: "99",
  displayKey: "#99",
  title: "Handle read-only disk during boot",
  url: issueUrl,
  state: { kind: "open", name: "Open" },
  author: { login: "semistrict", name: "Ramon" },
  assignees: [],
  labels: [],
  body: "",
  createdAt: "2026-12-31T08:00:00Z",
  updatedAt: "2026-12-31T09:00:00Z",
  commentCount: 0,
  comments: [],
  commentsUnavailable: false,
  nextCommentsCursor: null,
  events: [],
  linkedPullRequests: [],
  reactions: [],
  capabilities: {
    comment: false,
    edit: false,
    close: false,
    reopen: false,
    assign: false,
    label: false,
    react: false,
  },
} as unknown as IssueDetail;

const testWorkstream = {
  id: "ws_123",
  title: "CladeFS reliability",
  goal: "Fix missed fsyncs and read-only boot handling",
  status: "active",
  teamSlug: "core",
  createdAt: "2026-12-31T08:00:00Z",
  updatedAt: "2026-12-31T09:00:00Z",
  taskCount: 3,
  doneTaskCount: 1,
  readyTaskCount: 1,
} as unknown as WorkstreamSummary;

const testWorkstreamItem = {
  id: "item_1",
  workstreamId: "ws_123",
  kind: "task",
  title: "Verify fsync retry loop",
  body: "Ensure pending guest writes flush before version commit.",
  status: "in_progress",
  priority: "high",
  createdAt: "2026-12-31T08:00:00Z",
  updatedAt: "2026-12-31T09:00:00Z",
} as unknown as WorkstreamItemRecord;

it("shows hover previews for pull-request and issue EntityLinks including custom triggers", async () => {
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        pullRequestEnvironment.previewCard(prTarget),
        AsyncResult.success(prPreview),
      ),
      Atom.initialValue(issueEnvironment.detail(issueTarget), AsyncResult.success(issueDetail)),
    ],
  });

  await using screen = await render(
    <RegistryContext value={registry}>
      <SharedTooltipProvider>
        <div className="flex gap-4 p-8">
          <EntityLink
            kind="pull-request"
            url={prUrl}
            target={prTarget}
            render={<Badge variant="outline" size="sm" render={<a href={prUrl} />} />}
          >
            PR #542
          </EntityLink>
          <EntityLink kind="issue" url={issueUrl} target={issueTarget}>
            Issue #99
          </EntityLink>
        </div>
      </SharedTooltipProvider>
    </RegistryContext>,
  );

  await userEvent.hover(screen.getByRole("link", { name: "PR #542" }));
  await expect.element(page.getByText(prPreview.title)).toBeVisible();
  await expect.element(page.getByText("semistrict/cladefs")).toBeVisible();
  await expect.element(page.getByText("Ramon (@semistrict)")).toBeVisible();

  await userEvent.hover(screen.getByRole("link", { name: "Issue #99" }));
  await expect.element(page.getByText("Handle read-only disk during boot")).toBeVisible();
});

it("shows hover preview cards for thread, workstream, and workstream-item EntityLinks", async () => {
  using _storeReset = {
    [Symbol.dispose]() {
      resetMultiplayerLiveStoreForTests();
    },
  };
  applyWorkstreamUpserted(testWorkstream);
  applyWorkstreamItemUpserted(testWorkstream.id, testWorkstreamItem, testWorkstream);

  await using screen = await render(
    <SharedTooltipProvider>
      <div className="flex gap-4 p-8">
        <EntityLink
          kind="thread"
          environmentId={environmentId}
          threadId={threadId}
          title="Fix missed fsyncs in cladefs"
          projectId={null}
        >
          Open thread
        </EntityLink>
        <EntityLink kind="workstream" workstreamId={testWorkstream.id}>
          Open workstream
        </EntityLink>
        <EntityLink
          kind="workstream-item"
          workstreamId={testWorkstream.id}
          itemId={testWorkstreamItem.id}
        >
          Open task
        </EntityLink>
      </div>
    </SharedTooltipProvider>,
  );

  const threadLink = screen.getByRole("link", { name: "Open thread" });
  await userEvent.hover(threadLink);
  await expect.element(page.getByText("Fix missed fsyncs in cladefs")).toBeVisible();
  await userEvent.unhover(threadLink);

  const workstreamLink = screen.getByRole("link", { name: "Open workstream" });
  await userEvent.hover(workstreamLink);
  await expect.element(page.getByText("CladeFS reliability")).toBeVisible();
  await expect
    .element(page.getByText("Fix missed fsyncs and read-only boot handling"))
    .toBeVisible();
  await userEvent.unhover(workstreamLink);

  await userEvent.hover(screen.getByRole("link", { name: "Open task" }));
  await expect.element(page.getByText("Verify fsync retry loop")).toBeVisible();
  await expect
    .element(page.getByText("Ensure pending guest writes flush before version commit."))
    .toBeVisible();
});
