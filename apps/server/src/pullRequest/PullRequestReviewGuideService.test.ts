import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Tracer from "effect/Tracer";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestActivity, PullRequestRef } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import type {
  ProviderChangeRequestDetail,
  ProviderChangeRequestStack,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";

import * as CloudReviewGuides from "../cloud/CloudReviewGuides.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as PullRequestReviewGuideService from "./PullRequestReviewGuideService.ts";

const projectId = ProjectId.make("project-1");
const ACME_APP: RepositoryIdentity = {
  canonicalKey: "github.com/acme/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/acme/app.git",
  },
  provider: SourceControlProviderKind.make("github"),
  displayName: "acme/app",
  owner: "acme",
  name: "app",
};

const reference: PullRequestRef = {
  projectId,
  host: "github.com",
  repository: "acme/app",
  number: 7,
};

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({ operation: "test.git", cwd, args, timeoutMs: 10_000 });
    return result.stdout.trim();
  });

const makeRepositories = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-guide-" });
  const remote = `${root}/remote`;
  const workspace = `${root}/workspace`;
  yield* fs.makeDirectory(remote);
  yield* git(remote, ["init", "--quiet", "--initial-branch=main"]);
  yield* git(remote, ["config", "user.email", "test@example.com"]);
  yield* git(remote, ["config", "user.name", "Test"]);
  const commit = (path: string, message: string, contents = message) =>
    fs
      .writeFileString(`${remote}/${path}`, contents)
      .pipe(
        Effect.andThen(git(remote, ["add", path])),
        Effect.andThen(git(remote, ["commit", "--quiet", "-m", message])),
        Effect.andThen(git(remote, ["rev-parse", "HEAD"])),
      );
  yield* commit("base.txt", "base");
  yield* git(remote, ["checkout", "--quiet", "-b", "stack-base"]);
  const lowerSha = yield* commit("lower.txt", "lower layer");
  yield* git(remote, ["checkout", "--quiet", "-b", "feature"]);
  const headSha = yield* commit(
    "feature.txt",
    "the change",
    Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n") + "\n",
  );
  yield* git(remote, ["checkout", "--quiet", "-b", "upper"]);
  const upperSha = yield* commit("upper.txt", "upper layer");
  yield* git(remote, ["checkout", "--quiet", "main"]);
  yield* commit("unrelated.txt", "main moved on");
  yield* git(root, ["clone", "--quiet", remote, workspace]);
  return { root, remote, workspace, headSha, lowerSha, upperSha };
});

const changeRequestDetail = (headSha: string): ProviderChangeRequestDetail => ({
  number: 7,
  title: "Add the feature",
  url: "https://github.com/acme/app/pull/7",
  author: { login: "octocat", name: null, avatarUrl: null },
  body: "Adds the feature.",
  baseBranch: "stack-base",
  headBranch: "feature",
  headSha,
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 10,
  deletions: 0,
  changedFiles: 1,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewRequestLogins: [],
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewerPermissions: {
    actions: ["merge"],
    comment: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
    requestReviewers: true,
  },
});

const activity: PullRequestActivity = {
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
};

const stack = (repositories: {
  readonly headSha: string;
  readonly lowerSha: string;
  readonly upperSha: string;
}): ProviderChangeRequestStack => ({
  id: "stack",
  number: 1,
  url: "https://example.com/stack/1",
  base: "main",
  layers: [
    {
      number: 6,
      title: "Lower",
      headSha: repositories.lowerSha,
      headBranch: "stack-base",
      state: "open",
    },
    {
      number: 7,
      title: "Add the feature",
      headSha: repositories.headSha,
      headBranch: "feature",
      state: "open",
    },
    {
      number: 8,
      title: "Upper",
      headSha: repositories.upperSha.slice(0, 12),
      headBranch: "upper",
      state: "open",
    },
    { number: 9, title: "Unpushed", headSha: "f".repeat(40), headBranch: "gone", state: "open" },
  ],
});

const makeService = (input: {
  readonly root: string;
  readonly remote: string;
  readonly workspace: string;
  readonly headSha: string;
  readonly lowerSha: string;
  readonly upperSha: string;
  readonly generate: TextGeneration.TextGeneration["Service"]["generateReviewGuide"];
  readonly stored: Deferred.Deferred<void>;
  readonly activity?: PullRequestActivity;
  readonly detail?: Partial<ProviderChangeRequestDetail>;
  readonly identity?: RepositoryIdentity;
  readonly locator?: RepositoryIdentity["locator"];
  readonly worktreesDirectory?: string;
  readonly gitDriver?: GitVcsDriver.GitVcsDriver["Service"];
  readonly cloudGuides?: CloudReviewGuides.CloudReviewGuides["Service"];
}) =>
  Effect.gen(function* () {
    const prHarness = yield* makePullRequestServiceHarness({
      projects: [
        {
          id: projectId,
          title: "App",
          workspaceRoot: input.workspace,
          defaultModelSelection: null,
          scripts: [],
          repositoryIdentity: {
            ...(input.identity ?? ACME_APP),
            locator: input.locator ?? { ...ACME_APP.locator, remoteUrl: input.remote },
          },
          createdAt: "2026-07-01T00:00:00.000Z",
          updatedAt: "2026-07-01T00:00:00.000Z",
        },
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.succeed({ ...changeRequestDetail(input.headSha), ...input.detail }),
          getChangeRequestActivity: () => Effect.succeed(input.activity ?? activity),
          getChangeRequestStack: () => Effect.succeed(stack(input)),
        }),
      ],
    });
    const textGeneration = TextGeneration.TextGeneration.of({
      ...TextGenerationOperations.fromRunner("Test", (request) =>
        Effect.fail(
          new TextGenerationError({
            operation: request.operation,
            detail: `Test runner does not handle ${request.operation}.`,
          }),
        ),
      ),
      generateReviewGuide: input.generate,
    });
    const baseLayer = PullRequestReviewGuideService.layer.pipe(
      Layer.provide(
        Layer.effect(
          PullRequestReviewGuides.PullRequestReviewGuideRepository,
          Effect.gen(function* () {
            const repository = yield* PullRequestReviewGuides.PullRequestReviewGuideRepository;
            return {
              get: repository.get,
              put: (key, guide) =>
                repository
                  .put(key, guide)
                  .pipe(Effect.tap(() => Deferred.succeed(input.stored, undefined))),
            } satisfies PullRequestReviewGuides.PullRequestReviewGuideRepository["Service"];
          }),
        ).pipe(Layer.provide(PullRequestReviewGuides.layer)),
      ),
      Layer.provide(prHarness.layer),
      Layer.provide(Layer.succeed(ProjectService.ProjectService, prHarness.projectService)),
      Layer.provide(ProviderRegistry.layerEmpty),
      Layer.provide(Layer.succeed(TextGeneration.TextGeneration, textGeneration)),
      Layer.provide(
        ServerSettings.layerTest({
          reviewGuidesEnabled: true,
          ...(input.worktreesDirectory === undefined
            ? {}
            : { worktreesDirectory: input.worktreesDirectory }),
        }),
      ),
      Layer.provide(ServerConfig.layerTest(input.root, { prefix: "t3-review-guide-config-" })),
    );
    const withCloudLayer =
      input.cloudGuides === undefined
        ? baseLayer
        : baseLayer.pipe(
            Layer.provide(Layer.succeed(CloudReviewGuides.CloudReviewGuides, input.cloudGuides)),
          );
    const context = yield* Layer.build(
      input.gitDriver === undefined
        ? withCloudLayer
        : withCloudLayer.pipe(
            Layer.provide(Layer.succeed(GitVcsDriver.GitVcsDriver, input.gitDriver)),
          ),
    );
    return Context.get(context, PullRequestReviewGuideService.PullRequestReviewGuideService);
  });

const layerBase = Layer.mergeAll(
  GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-review-guide-git-" })),
    Layer.provideMerge(VcsProcess.layer),
  ),
  SqlitePersistence.layerMemory,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// A run forks into the service's scope, so a test learns it settled when the run's `write` span
// ends; the run records its outcome synchronously right after.
const watchRuns = Effect.gen(function* () {
  const ended = yield* Queue.unbounded<void>();
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      if (options.name !== "PullRequestReviewGuideService.write") return span;
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        Queue.offerUnsafe(ended, undefined);
      };
      return span;
    },
  });
  return {
    generate: (
      service: PullRequestReviewGuideService.PullRequestReviewGuideService["Service"],
      input: PullRequestRef,
    ) => service.generate(input).pipe(Effect.withTracer(tracer)),
    settled: (
      service: PullRequestReviewGuideService.PullRequestReviewGuideService["Service"],
      input: PullRequestRef,
    ) => Queue.take(ended).pipe(Effect.andThen(service.get(input))),
  };
});

it.layer(layerBase, { excludeTestServices: true })("PullRequestReviewGuideService", (it) => {
  it.effect("refuses to write a guide for a head that is not a commit hash", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const workspace = `${repositories.root}/single-branch`;
      yield* git(repositories.root, [
        "clone",
        "--quiet",
        "--no-local",
        "--single-branch",
        "--branch",
        "main",
        `${repositories.root}/remote`,
        workspace,
      ]);
      yield* git(workspace, ["fetch", "--quiet", "origin", "feature"]);
      const stored = yield* Deferred.make<void>();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fetchedRefs: Array<string> = [];
      let generated = 0;
      const observedDriver: GitVcsDriver.GitVcsDriver["Service"] = {
        ...driver,
        execute: (call) =>
          Effect.gen(function* () {
            const ref = call.args.at(-1);
            if (call.args[0] === "fetch" && ref !== undefined) {
              fetchedRefs.push(ref);
            }
            return yield* driver.execute(call);
          }),
      };
      const service = yield* makeService({
        ...repositories,
        headSha: `--upload-pack=touch ${repositories.root}/injected`,
        workspace,
        stored,
        identity: {
          ...ACME_APP,
          canonicalKey: "github.com/acme/refused-head",
          displayName: "acme/refused-head",
          name: "refused-head",
        },
        gitDriver: observedDriver,
        generate: () =>
          Effect.sync(() => {
            generated += 1;
            return { stops: [] };
          }),
      });
      const guideReference = { ...reference, repository: "acme/refused-head" };
      const runs = yield* watchRuns;
      yield* runs.generate(service, guideReference);
      const result = yield* runs.settled(service, guideReference);
      assert.isFalse(yield* Deferred.isDone(stored), "a guide was written");
      assert.strictEqual(result.run?._tag, "Failed");
      const detail = result.run?._tag === "Failed" ? result.run.detail : "";
      assert.include(detail, "not a commit hash");
      // Only the host's own head ref is tried.
      assert.notInclude(detail, "refs/merge-requests/");
      assert.strictEqual(generated, 0);
      assert.isFalse(fetchedRefs.some((ref) => ref.startsWith("-")));
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(`${repositories.root}/injected`));
    }),
  );

  it.effect.each(["rewritten", "configured"] as const)(
    "measures only the PR change through the renamed remote matched by its %s URL",
    (locatorUrl) =>
      Effect.gen(function* () {
        const repositories = yield* makeRepositories;
        const fork = `${repositories.root}/fork`;
        yield* git(repositories.root, ["clone", "--quiet", repositories.remote, fork]);
        yield* git(fork, ["branch", "stack-base", "main~1"]);
        // The cached identity still names origin, which now belongs to the stale fork.
        yield* git(repositories.workspace, ["remote", "rename", "origin", "upstream"]);
        yield* git(repositories.workspace, ["remote", "add", "origin", fork]);
        yield* git(repositories.workspace, [
          "config",
          `url.${repositories.remote}.insteadOf`,
          "review-upstream:",
        ]);
        yield* git(repositories.workspace, ["remote", "set-url", "upstream", "review-upstream:"]);
        const changed = yield* Deferred.make<string>();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const stored = yield* Deferred.make<void>();
        const service = yield* makeService({
          ...repositories,
          ...(locatorUrl === "configured"
            ? { locator: { ...ACME_APP.locator, remoteUrl: "review-upstream:" } }
            : {}),
          stored,
          generate: (input) =>
            git(input.cwd, ["diff", "--name-only", `${input.baseCommit}...HEAD`]).pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
              Effect.orDie,
              Effect.flatMap((names) => Deferred.succeed(changed, names)),
              Effect.as({ stops: [] }),
            ),
        });
        yield* service.generate(reference);
        assert.strictEqual(yield* Deferred.await(changed), "feature.txt");
        yield* Deferred.await(stored);
        const result = yield* service.get(reference);
        assert.strictEqual(result.guide?.headSha, repositories.headSha);
        assert.deepStrictEqual(result.guide?.stops[0]?.files, [{ path: "feature.txt" }]);
      }),
  );

  it.effect("checks the head out under the configured worktree location", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Not created yet: the run makes it, as a thread worktree would.
      const worktreesDirectory = path.join(repositories.root, "external-drive", "worktrees");
      const checkout = yield* Deferred.make<string>();
      const stored = yield* Deferred.make<void>();
      const service = yield* makeService({
        ...repositories,
        stored,
        worktreesDirectory,
        generate: (input) => Deferred.succeed(checkout, input.cwd).pipe(Effect.as({ stops: [] })),
      });
      yield* service.generate(reference);
      const cwd = yield* Deferred.await(checkout);
      yield* Deferred.await(stored);
      assert.isTrue(
        cwd.startsWith(path.join(worktreesDirectory, "review-guide-")),
        `checkout ${cwd} is outside ${worktreesDirectory}`,
      );
      assert.deepStrictEqual(yield* fs.readDirectory(worktreesDirectory), []);
    }),
  );

  it.effect("keeps excerpts despite the checkout's diff driver and a failing hook", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        `${repositories.workspace}/.git/info/attributes`,
        "feature.txt diff=blank\n",
      );
      yield* git(repositories.workspace, ["config", "diff.blank.textconv", "true"]);
      const hook = `${repositories.workspace}/.git/hooks/post-checkout`;
      yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(hook, 0o755);
      const stored = yield* Deferred.make<void>();
      const service = yield* makeService({
        ...repositories,
        stored,
        generate: () =>
          Effect.succeed({
            stops: [
              {
                title: "The feature",
                summary: "The change.",
                attention: null,
                excerpts: [
                  {
                    path: "feature.txt",
                    side: "new",
                    startMatch: "line 1",
                    endMatch: "line 3",
                    caption: "",
                  },
                ],
                files: [],
                notes: [
                  {
                    path: "feature.txt",
                    side: "new",
                    lineMatch: "line 2",
                    title: "Middle line",
                    body: "Anchored by match line.",
                  },
                ],
                questions: [],
              },
            ],
          }),
      });
      const runs = yield* watchRuns;
      yield* runs.generate(service, reference);
      const result = yield* runs.settled(service, reference);
      assert.notStrictEqual(result.run?._tag, "Failed", JSON.stringify(result.run));
      assert.deepStrictEqual(result.guide?.stops[0]?.excerpts, [
        { path: "feature.txt", side: "new", start: 1, end: 3, caption: "" },
      ]);
      assert.deepStrictEqual(result.guide?.stops[0]?.notes, [
        {
          path: "feature.txt",
          side: "new",
          line: 2,
          title: "Middle line",
          body: "Anchored by match line.",
        },
      ]);
    }),
  );

  it.effect("resolves old-side match lines on renamed files and rejects non-distinct matches", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const fs = yield* FileSystem.FileSystem;
      yield* git(repositories.remote, ["checkout", "--quiet", "stack-base"]);
      yield* fs.writeFileString(
        `${repositories.remote}/legacy.txt`,
        ["old header", "shared line", "removed body", "shared line", "keep tail", ""].join("\n"),
      );
      yield* git(repositories.remote, ["add", "legacy.txt"]);
      yield* git(repositories.remote, ["commit", "--quiet", "-m", "add legacy"]);
      yield* git(repositories.remote, ["checkout", "--quiet", "-b", "rename-feature"]);
      yield* git(repositories.remote, ["mv", "legacy.txt", "renamed.txt"]);
      yield* fs.writeFileString(
        `${repositories.remote}/renamed.txt`,
        ["old header", "shared line", "added body", "shared line", "keep tail", ""].join("\n"),
      );
      yield* git(repositories.remote, ["add", "renamed.txt"]);
      const renameHead = yield* git(repositories.remote, [
        "commit",
        "--quiet",
        "-m",
        "rename and edit",
      ]).pipe(Effect.andThen(git(repositories.remote, ["rev-parse", "HEAD"])));
      const stored = yield* Deferred.make<void>();
      const service = yield* makeService({
        ...repositories,
        headSha: renameHead,
        detail: { headBranch: "rename-feature", headSha: renameHead },
        stored,
        generate: () =>
          Effect.succeed({
            stops: [
              {
                title: "Renamed file",
                summary: "Replaces the body.",
                attention: null,
                excerpts: [
                  // Ambiguous match ("shared line" appears twice) is rejected.
                  {
                    path: "renamed.txt",
                    side: "new",
                    startMatch: "shared line",
                    endMatch: "added body",
                    caption: "ambiguous",
                  },
                  // Distinct old-side match resolves against baseCommit:legacy.txt.
                  {
                    path: "renamed.txt",
                    side: "old",
                    startMatch: "removed body",
                    endMatch: "removed body",
                    caption: "removed",
                  },
                ],
                files: [],
                notes: [
                  {
                    path: "renamed.txt",
                    side: "old",
                    lineMatch: "removed body",
                    title: "Old implementation",
                    body: "Matched against the pre-rename file.",
                  },
                ],
                questions: [],
              },
            ],
          }),
      });
      const runs = yield* watchRuns;
      yield* runs.generate(service, reference);
      const result = yield* runs.settled(service, reference);
      assert.notStrictEqual(result.run?._tag, "Failed", JSON.stringify(result.run));
      assert.deepStrictEqual(result.guide?.stops[0]?.excerpts, [
        { path: "renamed.txt", side: "old", start: 3, end: 3, caption: "removed" },
      ]);
      assert.deepStrictEqual(result.guide?.stops[0]?.notes, [
        {
          path: "renamed.txt",
          side: "old",
          line: 3,
          title: "Old implementation",
          body: "Matched against the pre-rename file.",
        },
      ]);
    }),
  );

  it.effect("writes a guide for a pull request on a fork whose canonical key is its upstream", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const parent = `${repositories.root}/parent`;
      yield* git(repositories.root, ["clone", "--quiet", "--bare", repositories.remote, parent]);
      yield* git(repositories.workspace, ["remote", "add", "upstream", parent]);
      const stored = yield* Deferred.make<void>();
      const service = yield* makeService({
        ...repositories,
        stored,
        identity: {
          ...ACME_APP,
          canonicalKey: "github.com/parent/app",
          displayName: "parent/app",
          owner: "parent",
          origin: { canonicalKey: "github.com/acme/app", remoteUrl: repositories.remote },
        },
        locator: { source: "git-remote", remoteName: "upstream", remoteUrl: parent },
        generate: () => Effect.succeed({ stops: [] }),
      });
      const runs = yield* watchRuns;
      yield* runs.generate(service, reference);
      const result = yield* runs.settled(service, reference);
      assert.notStrictEqual(result.run?._tag, "Failed", JSON.stringify(result.run));
      assert.strictEqual(result.guide?.headSha, repositories.headSha);
    }),
  );

  it.effect(
    "stores and reads review guides through D7 Cloud with creator, fallback agent, and org pinning",
    () =>
      Effect.gen(function* () {
        const repositories = yield* makeRepositories;
        const stored = yield* Deferred.make<void>();
        let cloudStored:
          | import("@t3tools/contracts/pullRequestReviewGuide").PullRequestReviewGuide
          | null = null;
        let cloudRevision = 0;
        const seenPutOptions: Array<CloudReviewGuides.CloudReviewGuidePutOptions | undefined> = [];
        const seenGetOptions: Array<CloudReviewGuides.CloudReviewGuideGetOptions | undefined> = [];
        const fallbackSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-6",
          options: [{ id: "effort", value: "high" }],
        };
        const cloudGuides: CloudReviewGuides.CloudReviewGuides["Service"] = {
          isLinked: Effect.succeed(true),
          get: (_key, options) => {
            seenGetOptions.push(options);
            return Effect.succeed({
              guide: Option.fromNullishOr(cloudStored),
              revision: cloudRevision,
              orgId: "org_acme",
            });
          },
          put: (_key, guide, options) => {
            seenPutOptions.push(options);
            return Effect.sync(() => {
              cloudRevision += 1;
              cloudStored = {
                ...guide,
                createdBy: {
                  userId: "u_alice",
                  displayName: "Alice",
                  login: "alice",
                  avatarUrl: "https://avatars.example/alice.png",
                },
              };
              return {
                _tag: "Saved" as const,
                guide: cloudStored,
                revision: cloudRevision,
                orgId: "org_acme",
              };
            });
          },
        };
        const service = yield* makeService({
          ...repositories,
          stored,
          cloudGuides,
          generate: () =>
            Effect.succeed({
              modelSelection: fallbackSelection,
              stops: [
                {
                  title: "Shared stop",
                  summary: "Stored in cloud.",
                  attention: null,
                  excerpts: [
                    {
                      path: "feature.txt",
                      side: "new",
                      startMatch: "line 1",
                      endMatch: "line 2",
                      caption: "",
                    },
                  ],
                  files: [],
                  notes: [],
                  questions: [],
                },
              ],
            }),
        });
        const runs = yield* watchRuns;
        yield* runs.generate(service, reference);
        const result = yield* runs.settled(service, reference);
        assert.notStrictEqual(result.run?._tag, "Failed", JSON.stringify(result.run));
        assert.deepStrictEqual(result.guide?.createdBy, {
          userId: "u_alice",
          displayName: "Alice",
          login: "alice",
          avatarUrl: "https://avatars.example/alice.png",
        });
        assert.deepStrictEqual(result.guide?.modelSelection, fallbackSelection);
        assert.strictEqual(result.guide?.agent?.model, "claude-opus-5-6");
        assert.deepStrictEqual(result.guide?.agent?.options, { effort: "high" });
        assert.isNotNull(cloudStored);
        assert.strictEqual(seenGetOptions[0]?.localProjectId, projectId);
        assert.deepStrictEqual(seenPutOptions[0], {
          localProjectId: projectId,
          orgId: "org_acme",
          expectedRevision: 0,
        });
      }),
  );

  it.effect(
    "keeps a locally saved rewrite visible when the cloud write fails until cloud advances",
    () =>
      Effect.gen(function* () {
        const repositories = yield* makeRepositories;
        const stored = yield* Deferred.make<void>();
        let cloudRevision = 1;
        let cloudStored: import("@t3tools/contracts/pullRequestReviewGuide").PullRequestReviewGuide =
          {
            headSha: repositories.lowerSha,
            generatedAt: "2026-07-01T00:00:00.000Z",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            createdBy: { userId: "u_alice", displayName: "Alice" },
            stops: [
              {
                title: "Older cloud stop",
                summary: "",
                attention: null,
                excerpts: [],
                files: [],
                notes: [],
                questions: [],
              },
            ],
          };
        const cloudGuides: CloudReviewGuides.CloudReviewGuides["Service"] = {
          isLinked: Effect.succeed(true),
          get: () =>
            Effect.succeed({
              guide: Option.some(cloudStored),
              revision: cloudRevision,
              orgId: "org_acme",
            }),
          put: () =>
            Effect.fail(new CloudReviewGuides.CloudReviewGuideError({ reason: "unauthorized" })),
        };
        const service = yield* makeService({
          ...repositories,
          stored,
          cloudGuides,
          generate: () =>
            Effect.succeed({
              stops: [
                {
                  title: "Local rewrite stop",
                  summary: "Saved locally when PUT was denied.",
                  attention: null,
                  excerpts: [],
                  files: [],
                  notes: [],
                  questions: [],
                },
              ],
            }),
        });
        const runs = yield* watchRuns;
        yield* runs.generate(service, reference);
        const result = yield* runs.settled(service, reference);
        assert.notStrictEqual(result.run?._tag, "Failed", JSON.stringify(result.run));
        assert.strictEqual(result.guide?.headSha, repositories.headSha);
        assert.strictEqual(result.guide?.stops[0]?.title, "Local rewrite stop");

        // Once cloud advances to a newer revision, reads pick up the newer shared guide.
        cloudRevision = 2;
        cloudStored = {
          ...cloudStored,
          headSha: repositories.upperSha,
          generatedAt: "2026-07-02T00:00:00.000Z",
          stops: [
            {
              title: "Newer shared stop",
              summary: "",
              attention: null,
              excerpts: [],
              files: [],
              notes: [],
              questions: [],
            },
          ],
        };
        const afterCloudAdvance = yield* service.get(reference);
        assert.strictEqual(afterCloudAdvance.guide?.headSha, repositories.upperSha);
        assert.strictEqual(afterCloudAdvance.guide?.stops[0]?.title, "Newer shared stop");
      }),
  );

  it.effect(
    "keeps the newer shared cloud guide when a concurrent writer wins during generation",
    () =>
      Effect.gen(function* () {
        const repositories = yield* makeRepositories;
        const stored = yield* Deferred.make<void>();
        const newerCloudGuide: import("@t3tools/contracts/pullRequestReviewGuide").PullRequestReviewGuide =
          {
            headSha: repositories.upperSha,
            generatedAt: "2026-07-02T00:00:00.000Z",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-5-6",
            },
            createdBy: { userId: "u_bob", displayName: "Bob" },
            stops: [
              {
                title: "Bob's newer guide",
                summary: "",
                attention: null,
                excerpts: [],
                files: [],
                notes: [],
                questions: [],
              },
            ],
          };
        let cloudGuide:
          | import("@t3tools/contracts/pullRequestReviewGuide").PullRequestReviewGuide
          | null = null;
        let cloudRevision = 0;
        const cloudGuides: CloudReviewGuides.CloudReviewGuides["Service"] = {
          isLinked: Effect.succeed(true),
          get: () =>
            Effect.succeed({
              guide: Option.fromNullishOr(cloudGuide),
              revision: cloudRevision,
              orgId: "org_acme",
            }),
          put: () =>
            Effect.sync(() => {
              cloudGuide = newerCloudGuide;
              cloudRevision = 1;
              return {
                _tag: "Conflict" as const,
                guide: newerCloudGuide,
                revision: 1,
                orgId: "org_acme",
              };
            }),
        };
        const service = yield* makeService({
          ...repositories,
          stored,
          cloudGuides,
          generate: () =>
            Effect.succeed({
              stops: [
                {
                  title: "Stale local stop",
                  summary: "",
                  attention: null,
                  excerpts: [],
                  files: [],
                  notes: [],
                  questions: [],
                },
              ],
            }),
        });
        const runs = yield* watchRuns;
        yield* runs.generate(service, reference);
        const result = yield* runs.settled(service, reference);
        assert.notStrictEqual(result.run?._tag, "Failed", JSON.stringify(result.run));
        assert.strictEqual(result.guide?.headSha, repositories.upperSha);
        assert.strictEqual(result.guide?.stops[0]?.title, "Bob's newer guide");
        assert.strictEqual(result.guide?.createdBy?.displayName, "Bob");
      }),
  );

  it.effect("includes settled overview threads after inline threads in settled review", () =>
    Effect.gen(function* () {
      const repositories = yield* makeRepositories;
      const settledReview = yield* Deferred.make<string>();
      const stored = yield* Deferred.make<void>();
      const makeComment = (id: string, login: string | null, body: string) => ({
        id,
        author: login === null ? null : { login, name: null, avatarUrl: null },
        body,
        createdAt: "2026-07-01T00:00:00Z",
        url: null,
      });
      const service = yield* makeService({
        ...repositories,
        stored,
        activity: {
          ...activity,
          reviewThreads: [
            {
              id: "inline-resolved",
              path: "src/a.ts",
              line: 3,
              side: "right",
              isResolved: true,
              isOutdated: false,
              comments: [makeComment("c1", "alice", "Keep inline check.")],
            },
          ],
          overviewThreads: [
            {
              id: "overview-resolved",
              path: null,
              line: null,
              side: "right",
              isResolved: true,
              isOutdated: false,
              comments: [makeComment("c2", "bob", "Drop the legacy fallback.")],
            },
            {
              id: "overview-unresolved",
              path: null,
              line: null,
              side: "right",
              isResolved: false,
              isOutdated: false,
              comments: [makeComment("c3", "carol", "Still open.")],
            },
            {
              id: "overview-outdated",
              path: null,
              line: null,
              side: "right",
              isResolved: false,
              isOutdated: true,
              comments: [makeComment("c4", "dave", "Old approach replaced.")],
            },
          ],
        },
        generate: (input) =>
          Deferred.succeed(settledReview, input.settledReview).pipe(Effect.as({ stops: [] })),
      });
      yield* service.generate(reference);
      assert.strictEqual(
        yield* Deferred.await(settledReview),
        [
          "- src/a.ts (resolved, alice): Keep inline check.",
          "- overview (resolved, bob): Drop the legacy fallback.",
          "- overview (outdated, dave): Old approach replaced.",
        ].join("\n"),
      );
      yield* Deferred.await(stored);
    }),
  );

  it.effect.each(["feature", "upper"] as const)(
    "measures a pull request landed by merging %s from before the merge",
    (branch) =>
      Effect.gen(function* () {
        const repositories = yield* makeRepositories;
        const { remote } = repositories;
        yield* git(remote, ["checkout", "--quiet", "stack-base"]);
        yield* git(remote, ["merge", "--quiet", "--no-ff", "-m", "Land it", branch]);
        const stored = yield* Deferred.make<void>();
        const service = yield* makeService({
          ...repositories,
          stored,
          detail: { state: "merged", mergedAt: "2026-07-03T00:00:00Z" },
          generate: () => Effect.succeed({ stops: [] }),
        });
        const runs = yield* watchRuns;
        yield* runs.generate(service, reference);
        const result = yield* runs.settled(service, reference);
        assert.notStrictEqual(result.run?._tag, "Failed", JSON.stringify(result.run));
        assert.deepStrictEqual(result.guide?.stops[0]?.files, [{ path: "feature.txt" }]);
      }),
  );
});
