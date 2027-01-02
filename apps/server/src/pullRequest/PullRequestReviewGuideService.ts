import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import {
  PullRequestOperationError,
  type PullRequestDetail,
  type PullRequestRef,
  type PullRequestStack,
} from "@t3tools/contracts/pullRequest";
import type {
  PullRequestReviewGuide,
  PullRequestReviewGuideAgent,
  PullRequestReviewGuideResult,
  PullRequestReviewGuideRun,
} from "@t3tools/contracts/pullRequestReviewGuide";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import type { ReviewGuideStackLayer } from "@t3tools/provider-core/server/textGeneration";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

import * as CloudReviewGuides from "../cloud/CloudReviewGuides.ts";
import * as ServerConfig from "../config.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import { PATCH_RENDER_PREFIX_ARGS } from "../vcs/GitVcsDriverCore.ts";
import * as PullRequestService from "./PullRequestService.ts";
import { ownPullRequestRepositories, pullRequestSyncKey } from "./pullRequestSyncKey.ts";
import { reviewGuideInputFromPullRequest } from "./pullRequestReviewGuideInput.ts";
import {
  normalizeReviewGuide,
  parseReviewGuideChange,
  type ReviewGuideChange,
  type ReviewGuideFileContents,
} from "./pullRequestReviewGuideNormalize.ts";

const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,64}$/;

/** Follows first parents from `baseTip` past every commit in `revList`, the ones containing the head. */
const commitBeforeLanding = (revList: string, baseTip: string) => {
  const firstParents = new Map<string, string | undefined>();
  for (const line of revList.split("\n")) {
    const [commit, firstParent] = line.split(" ");
    if (commit) firstParents.set(commit, firstParent);
  }
  let commit = baseTip;
  for (let parent = firstParents.get(commit); parent; parent = firstParents.get(commit)) {
    commit = parent;
  }
  return commit;
};

export class PullRequestReviewGuideService extends Context.Service<
  PullRequestReviewGuideService,
  {
    readonly get: (
      input: PullRequestRef,
    ) => Effect.Effect<PullRequestReviewGuideResult, PullRequestService.PullRequestError>;
    readonly generate: (
      input: PullRequestRef,
    ) => Effect.Effect<
      PullRequestReviewGuideResult & { readonly started: boolean },
      PullRequestService.PullRequestError
    >;
  }
>()("t3/pullRequest/PullRequestReviewGuideService") {}

const keyString = (key: ThreadPullRequestKey) => `${key.host}/${key.repository}#${key.number}`;

const nowIso = Clock.currentTimeMillis.pipe(
  Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis))),
);

const DRIVER_LABELS: Readonly<Record<string, string>> = {
  codex: "Codex",
  claudeAgent: "Claude",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  cursor: "Cursor",
  kiro: "Kiro",
  muse: "Muse",
  pi: "Pi",
};

function resolveGuideAgent(
  modelSelection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): PullRequestReviewGuideAgent {
  const provider = providers.find(
    (candidate) => candidate.instanceId === modelSelection.instanceId,
  );
  const modelEntry = provider?.models.find((candidate) => candidate.slug === modelSelection.model);
  const providerKey = provider?.driver ?? modelSelection.instanceId;
  const providerLabel = provider?.displayName ?? DRIVER_LABELS[providerKey];
  const primitiveOptions: Record<string, string | number | boolean | null> = {};
  for (const option of modelSelection.options ?? []) {
    primitiveOptions[option.id] = option.value;
  }
  return {
    provider: providerKey,
    ...(providerLabel ? { providerLabel } : {}),
    model: modelSelection.model,
    ...(modelEntry?.name ? { modelLabel: modelEntry.name } : {}),
    ...(Object.keys(primitiveOptions).length > 0 ? { options: primitiveOptions } : {}),
  };
}

const make = Effect.gen(function* () {
  const pullRequests = yield* PullRequestService.PullRequestService;
  const guides = yield* PullRequestReviewGuides.PullRequestReviewGuideRepository;
  const cloudGuides = yield* Effect.serviceOption(CloudReviewGuides.CloudReviewGuides);
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const serviceScope = yield* Effect.scope;
  const random = yield* SecureRandom.SecureRandom;
  const runs = yield* Ref.make<ReadonlyMap<string, PullRequestReviewGuideRun>>(new Map());
  // Tracks the cloud revision observed when a local guide write failed to publish, so subsequent
  // reads keep that local rewrite visible until cloud advances to a newer revision.
  const unsyncedLocalBaselines = yield* Ref.make<ReadonlyMap<string, number | null>>(new Map());
  // Serialize claims and guide writes so a newer claim cannot steal ownership between checking and storing.
  const ownership = yield* Semaphore.make(1);

  const keyFor = Effect.fn("PullRequestReviewGuideService.keyFor")(function* (
    input: PullRequestRef,
  ) {
    const project = Option.getOrUndefined(
      yield* projects.getShell(input.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    const key = pullRequestSyncKey(input, project?.repositoryIdentity ?? undefined);
    if (key === null || project === undefined) {
      return yield* new PullRequestOperationError({
        operation: "reviewGuide",
        detail: "Could not identify this pull request's host.",
      });
    }
    return { key, workspaceRoot: project.workspaceRoot, identity: project.repositoryIdentity };
  });

  const requireOwnRepository = Effect.fn("PullRequestReviewGuideService.requireOwnRepository")(
    function* (key: ThreadPullRequestKey, identity: RepositoryIdentity | null | undefined) {
      const own = ownPullRequestRepositories(identity).find(
        (candidate) =>
          candidate.key.host === key.host && candidate.key.repository === key.repository,
      );
      if (own === undefined) {
        return yield* new PullRequestOperationError({
          operation: "generateReviewGuide",
          detail:
            "Guides are written from this project's checkout, and this pull request is in another repository. Write it from a project that is a checkout of that repository.",
        });
      }
      return own.locator;
    },
  );

  const readLocalStored = (key: ThreadPullRequestKey) =>
    guides.get(key).pipe(
      Effect.mapError(
        (cause) =>
          new PullRequestOperationError({
            operation: "reviewGuide",
            detail: "Could not read the stored review guide.",
            cause,
          }),
      ),
      Effect.map(Option.getOrNull),
    );

  const clearUnsyncedBaseline = (keyId: string) =>
    Ref.update(unsyncedLocalBaselines, (map) => {
      if (!map.has(keyId)) return map;
      const next = new Map(map);
      next.delete(keyId);
      return next;
    });

  const recordUnsyncedBaseline = (keyId: string, revision: number | null) =>
    Ref.update(unsyncedLocalBaselines, (map) => {
      const next = new Map(map);
      next.set(keyId, revision);
      return next;
    });

  const readStored = Effect.fn("PullRequestReviewGuideService.readStored")(function* (
    key: ThreadPullRequestKey,
    localProjectId: string,
  ) {
    const keyId = keyString(key);
    const localPromise = readLocalStored(key);
    if (Option.isSome(cloudGuides) && (yield* cloudGuides.value.isLinked)) {
      const [cloudResult, localGuide] = yield* Effect.all(
        [
          cloudGuides.value.get(key, { localProjectId }).pipe(
            Effect.asSome,
            Effect.catch((error) =>
              Effect.logWarning("Could not read review guide from D7 Cloud; falling back locally", {
                key: keyId,
                reason: error.reason,
              }).pipe(Effect.as(Option.none<CloudReviewGuides.CloudReviewGuideGetResult>())),
            ),
          ),
          localPromise,
        ],
        { concurrency: "unbounded" },
      );
      if (Option.isSome(cloudResult)) {
        const cloudGuide = Option.getOrNull(cloudResult.value.guide);
        const cloudRevision = cloudResult.value.revision;
        if (cloudGuide === null) {
          return localGuide;
        }
        if (localGuide === null) {
          return cloudGuide;
        }
        const baselines = yield* Ref.get(unsyncedLocalBaselines);
        if (baselines.has(keyId)) {
          const recordedBaseline = baselines.get(keyId) ?? null;
          if (recordedBaseline === cloudRevision) {
            return localGuide;
          }
          yield* clearUnsyncedBaseline(keyId);
          return cloudGuide;
        }
        const localMs = Date.parse(localGuide.generatedAt);
        const cloudMs = Date.parse(cloudGuide.generatedAt);
        if (Number.isFinite(localMs) && Number.isFinite(cloudMs) && localMs > cloudMs) {
          return localGuide;
        }
        return cloudGuide;
      }
      return localGuide;
    }
    return yield* localPromise;
  });

  const get: PullRequestReviewGuideService["Service"]["get"] = Effect.fn(
    "PullRequestReviewGuideService.get",
  )(function* (input) {
    const { key } = yield* keyFor(input);
    const [guide, detail, current] = yield* Effect.all(
      [readStored(key, input.projectId), pullRequests.detail(input), Ref.get(runs)],
      { concurrency: "unbounded" },
    );
    return {
      guide,
      run: current.get(keyString(key)) ?? null,
      currentHeadSha: detail.headSha ?? null,
    };
  });

  const checkoutHead = Effect.fn("PullRequestReviewGuideService.checkoutHead")(function* (
    workspaceRoot: string,
    locator: RepositoryIdentity["locator"],
    detail: PullRequestDetail,
    headSha: string,
    stack: PullRequestStack | null,
    runId: string,
    worktreesDirectory: string,
  ) {
    const checkoutParent = resolveWorktreesDirectory(
      worktreesDirectory,
      config.worktreesDir,
      paths,
      yield* HostProcess.HomeDirectory,
    );
    if (checkoutParent === null) {
      return yield* new PullRequestOperationError({
        operation: "generateReviewGuide",
        detail:
          "The worktree location must be an absolute folder on this machine, not a drive root. Change it in Settings → Worktrees.",
      });
    }
    // Identity names can be stale; the identity keeps a remote's URL before or after insteadOf.
    const names = yield* git
      .execute({
        operation: "PullRequestReviewGuideService.listRemotes",
        cwd: workspaceRoot,
        args: ["remote"],
      })
      .pipe(Effect.map((result) => result.stdout.split("\n").filter((name) => name.length > 0)));
    const remote = yield* Effect.findFirst(
      [locator.remoteName, ...names.filter((name) => name !== locator.remoteName)],
      (name) =>
        Effect.forEach(
          [
            ["remote", "get-url", "--", name],
            ["config", "--get-all", `remote.${name}.url`],
          ],
          (args) =>
            git
              .execute({
                operation: "PullRequestReviewGuideService.remoteUrl",
                cwd: workspaceRoot,
                args,
              })
              .pipe(
                Effect.map(
                  (result) =>
                    withoutRemoteUrlCredentials(result.stdout.split("\n")[0]?.trim() ?? "") ===
                    locator.remoteUrl,
                ),
                Effect.orElseSucceed(() => false),
              ),
          { concurrency: "unbounded" },
        ).pipe(Effect.map((matches) => matches.includes(true))),
    ).pipe(Effect.map(Option.getOrUndefined));
    if (remote === undefined) {
      return yield* new PullRequestOperationError({
        operation: "generateReviewGuide",
        detail: "This project's checkout no longer has a remote for the pull request's repository.",
      });
    }
    const fetch = (args: ReadonlyArray<string>) =>
      git.execute({
        operation: "PullRequestReviewGuideService.fetch",
        cwd: workspaceRoot,
        args: ["fetch", "--quiet", "--no-tags", "--", remote, ...args],
        timeoutMs: 5 * 60_000,
      });
    // Reject invalid branch names and refspec operators before fetching host-provided names.
    yield* git
      .execute({
        operation: "PullRequestReviewGuideService.checkBaseBranch",
        cwd: workspaceRoot,
        args: ["check-ref-format", "--branch", detail.baseBranch],
      })
      .pipe(
        Effect.filterOrFail(
          () => !detail.baseBranch.startsWith("+") && !detail.baseBranch.includes(":"),
          () =>
            new PullRequestOperationError({
              operation: "generateReviewGuide",
              detail: "The pull request's base branch name is not one git can fetch.",
            }),
        ),
      );
    // FETCH_HEAD is workspace-global; isolate this run's base from concurrent fetches.
    const baseRef = `refs/t3/review-guide/${runId}/base`;
    // Registered before the fetch: git can write the ref before an interrupt reaches the fetch.
    yield* Effect.addFinalizer(() =>
      git
        .execute({
          operation: "PullRequestReviewGuideService.dropBaseRef",
          cwd: workspaceRoot,
          args: ["update-ref", "-d", baseRef],
        })
        .pipe(Effect.ignore({ log: true })),
    );
    yield* fetch([`+refs/heads/${detail.baseBranch}:${baseRef}`]);
    const baseTip = yield* git.resolveCommit({ cwd: workspaceRoot, revision: baseRef });
    const fetchHead = Effect.fn("PullRequestReviewGuideService.fetchHead")(function* (
      number: number,
      reportedSha: string,
      branch: string,
    ) {
      const sha = reportedSha.toLowerCase();
      if (!COMMIT_HASH_PATTERN.test(sha)) {
        return yield* new PullRequestOperationError({
          operation: "generateReviewGuide",
          detail: `The host reported a head for #${number} that is not a commit hash.`,
        });
      }
      // rev-parse prefers same-named branches/tags over short hashes.
      const resolveHead = git.resolveCommit({ cwd: workspaceRoot, revision: sha }).pipe(
        Effect.filterOrFail(
          ({ commitSha }) => commitSha.startsWith(sha),
          ({ commitSha }) =>
            new PullRequestOperationError({
              operation: "generateReviewGuide",
              detail: `${sha} names ${commitSha} here, a branch or tag rather than the commit.`,
            }),
        ),
      );
      const fetchAndResolve = (ref: string) => fetch([ref]).pipe(Effect.andThen(resolveHead));
      const headRef = sourceControlDefinitions.get(detail.provider).changeRequestHeadRef?.(number);
      const branchRef = `refs/heads/${branch}`;
      const checkBranch = git.execute({
        operation: "PullRequestReviewGuideService.checkHeadBranch",
        cwd: workspaceRoot,
        args: ["check-ref-format", branchRef],
      });
      const sources = [
        { source: "local objects", head: resolveHead },
        ...(sha.length === 40 || sha.length === 64
          ? [{ source: "the commit", head: fetchAndResolve(sha) }]
          : []),
        {
          source: `branch ${branch}`,
          head: checkBranch.pipe(Effect.andThen(fetchAndResolve(branchRef))),
        },
        ...(headRef === undefined ? [] : [{ source: headRef, head: fetchAndResolve(headRef) }]),
      ];
      const failures: Array<string> = [];
      for (const { source, head } of sources) {
        const result = yield* Effect.result(head);
        if (Result.isSuccess(result)) return result.success;
        failures.push(`${source}: ${result.failure.detail}`);
      }
      return yield* new PullRequestOperationError({
        operation: "generateReviewGuide",
        detail: `Could not find head ${sha} of #${number}. ${failures.join(" ")}`,
      });
    });
    const resolvedHead = yield* fetchHead(detail.number, headSha, detail.headBranch);
    const layers: ReadonlyArray<ReviewGuideStackLayer> = yield* Effect.forEach(
      stack?.layers ?? [],
      (layer) => {
        const described = { number: layer.number, title: layer.title ?? null, state: layer.state };
        if (layer.number === detail.number) return Effect.succeed({ ...described, headSha });
        const sha = layer.headSha;
        if (sha === undefined) return Effect.succeed({ ...described, headSha: null });
        return fetchHead(layer.number, sha, layer.headBranch).pipe(
          Effect.map(({ commitSha }) => ({ ...described, headSha: commitSha })),
          Effect.catch((error) =>
            Effect.logInfo("Review guide could not read a stack layer's head", {
              layer: layer.number,
              detail: error.detail,
            }).pipe(Effect.as({ ...described, headSha: null })),
          ),
        );
      },
      { concurrency: 4 },
    );
    const directory = yield* fileSystem.makeDirectory(checkoutParent, { recursive: true }).pipe(
      Effect.andThen(
        fileSystem.makeTempDirectoryScoped({
          directory: checkoutParent,
          prefix: "review-guide-",
        }),
      ),
      Effect.mapError(
        (cause) =>
          new PullRequestOperationError({
            operation: "generateReviewGuide",
            detail: `Could not use the worktree location ${checkoutParent}. Check that its drive is available and writable, or change it in Settings → Worktrees.`,
            cause,
          }),
      ),
    );
    const path = `${directory}/checkout`;
    yield* git.execute({
      operation: "PullRequestReviewGuideService.addWorktree",
      cwd: workspaceRoot,
      // Scratch checkout for reading the change: repository hooks (installs, LFS) only slow or fail it.
      args: [
        "-c",
        "core.hooksPath=/dev/null",
        "worktree",
        "add",
        "--detach",
        "--quiet",
        path,
        resolvedHead.commitSha,
      ],
      timeoutMs: 5 * 60_000,
    });
    yield* Effect.addFinalizer(() =>
      git
        .removeWorktree({ cwd: workspaceRoot, path, force: true })
        .pipe(Effect.ignore({ log: true })),
    );
    const mergeBaseWith = (revision: string) =>
      git
        .execute({
          operation: "PullRequestReviewGuideService.mergeBase",
          cwd: path,
          args: ["merge-base", revision, "HEAD"],
        })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const mergeBase = yield* mergeBaseWith(baseTip.commitSha);
    // A head landed by a merge commit is in the base branch, so its merge base is itself. Measure
    // from the base branch's last commit without it; a shallow clone may not have that history.
    const baseCommit =
      detail.state === "merged" && mergeBase === resolvedHead.commitSha
        ? yield* git
            .execute({
              operation: "PullRequestReviewGuideService.isShallowRepository",
              cwd: path,
              args: ["rev-parse", "--is-shallow-repository"],
            })
            .pipe(
              Effect.filterOrFail((result) => result.stdout.trim() === "false"),
              Effect.andThen(
                git.execute({
                  operation: "PullRequestReviewGuideService.commitsSinceHead",
                  cwd: path,
                  args: ["rev-list", "--parents", "--ancestry-path", `HEAD..${baseTip.commitSha}`],
                  maxOutputBytes: 64 * 1024 * 1024,
                }),
              ),
              Effect.flatMap(({ stdout }) =>
                mergeBaseWith(commitBeforeLanding(stdout, baseTip.commitSha)),
              ),
              Effect.orElseSucceed(() => mergeBase),
            )
        : mergeBase;
    return { path, baseCommit, stack: layers };
  });

  const readChange = Effect.fn("PullRequestReviewGuideService.readChange")(function* (
    cwd: string,
    baseCommit: string,
  ) {
    const diff = (args: ReadonlyArray<string>) =>
      git
        .execute({
          operation: "PullRequestReviewGuideService.readChange",
          cwd,
          // Override user diff settings that hide submodule updates or change the headers the parser reads.
          args: [
            "-c",
            "core.quotePath=false",
            "diff",
            "--ignore-submodules=none",
            "--submodule=short",
            ...PATCH_RENDER_PREFIX_ARGS,
            ...args,
            `${baseCommit}...HEAD`,
          ],
          timeoutMs: 60_000,
          maxOutputBytes: 64 * 1024 * 1024,
        })
        .pipe(Effect.map((result) => result.stdout));
    const [nameOnly, patch] = yield* Effect.all(
      [
        diff(["--name-only", "-z"]),
        diff([
          "--unified=0",
          "--inter-hunk-context=0",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
        ]),
      ],
      { concurrency: "unbounded" },
    );
    return parseReviewGuideChange(nameOnly, patch);
  });

  const readReferencedFiles = Effect.fn("PullRequestReviewGuideService.readReferencedFiles")(
    function* (
      cwd: string,
      baseCommit: string,
      generated: TextGeneration.ReviewGuideGenerationResult,
      change: ReviewGuideChange,
    ) {
      const changed = new Set(change.files);
      const needed = new Map<string, Set<"new" | "old">>();
      for (const stop of generated.stops) {
        for (const excerpt of stop.excerpts) {
          if (!changed.has(excerpt.path)) continue;
          let sides = needed.get(excerpt.path);
          if (sides === undefined) {
            sides = new Set();
            needed.set(excerpt.path, sides);
          }
          sides.add(excerpt.side);
        }
      }
      const entries = [...needed.entries()].flatMap(([filePath, sides]) =>
        [...sides].map((side) => ({ filePath, side })),
      );
      const loaded = yield* Effect.forEach(
        entries,
        ({ filePath, side }) => {
          const revision = side === "new" ? "HEAD" : baseCommit;
          const gitPath = side === "new" ? filePath : (change.oldPaths.get(filePath) ?? filePath);
          return git
            .execute({
              operation: "PullRequestReviewGuideService.readFile",
              cwd,
              args: ["cat-file", "blob", `${revision}:${gitPath}`],
              timeoutMs: 15_000,
              maxOutputBytes: 16 * 1024 * 1024,
            })
            .pipe(
              Effect.map((result) => ({
                filePath,
                side,
                // A truncated or binary file cannot safely verify whole-file match uniqueness.
                content:
                  result.stdoutTruncated || result.stdout.includes("\0")
                    ? undefined
                    : result.stdout,
              })),
              Effect.orElseSucceed(() => ({ filePath, side, content: undefined })),
            );
        },
        { concurrency: 8 },
      );
      const contents = new Map<string, { new?: string | undefined; old?: string | undefined }>();
      for (const { filePath, side, content } of loaded) {
        if (content === undefined) continue;
        const entry = contents.get(filePath) ?? {};
        entry[side] = content;
        contents.set(filePath, entry);
      }
      return contents as ReadonlyMap<string, ReviewGuideFileContents>;
    },
  );

  const write = Effect.fn("PullRequestReviewGuideService.write")(function* (
    input: PullRequestRef,
    key: ThreadPullRequestKey,
    workspaceRoot: string,
    locator: RepositoryIdentity["locator"],
    detail: PullRequestDetail,
    headSha: string,
    runId: string,
    owns: Effect.Effect<boolean>,
  ) {
    const cloudBaseline =
      Option.isSome(cloudGuides) && (yield* cloudGuides.value.isLinked)
        ? yield* cloudGuides.value.get(key, { localProjectId: input.projectId }).pipe(
            Effect.map((res) => ({ revision: res.revision, orgId: res.orgId })),
            Effect.orElseSucceed(() => null),
          )
        : null;
    const [activity, settings, providers, stack] = yield* Effect.all(
      [
        pullRequests.activity(input),
        serverSettings.getSettings,
        providerRegistry.getProviders,
        pullRequests.stack(input).pipe(Effect.orElseSucceed(() => null)),
      ],
      { concurrency: "unbounded" },
    );
    const projectSettings = resolveProjectSettings(settings, input.projectId).settings;
    const modelSelection = ServerSettings.resolveReviewGuideModelSelection(
      projectSettings,
      providers,
      input.projectId,
    );
    const { generated, change, fileContents } = yield* checkoutHead(
      workspaceRoot,
      locator,
      detail,
      headSha,
      stack,
      runId,
      settings.worktreesDirectory,
    ).pipe(
      Effect.flatMap((checkout) =>
        Effect.all(
          {
            generated: textGeneration.generateReviewGuide({
              ...reviewGuideInputFromPullRequest(detail, activity, checkout.baseCommit),
              cwd: checkout.path,
              projectCwd: workspaceRoot,
              modelSelection,
              projectId: input.projectId,
              instructions: projectSettings.reviewGuideInstructions,
              stack: checkout.stack,
            }),
            change: readChange(checkout.path, checkout.baseCommit),
          },
          { concurrency: "unbounded" },
        ).pipe(
          Effect.flatMap(({ generated, change }) =>
            readReferencedFiles(checkout.path, checkout.baseCommit, generated, change).pipe(
              Effect.map((fileContents) => ({ generated, change, fileContents })),
            ),
          ),
        ),
      ),
      Effect.scoped,
    );
    const normalized = normalizeReviewGuide(generated, change, fileContents);
    if (normalized.rejectedMatches.length > 0) {
      yield* Effect.logWarning("Review guide dropped invalid or non-distinct match lines", {
        key: keyString(key),
        rejectedCount: normalized.rejectedMatches.length,
        rejected: normalized.rejectedMatches,
      });
    }
    const effectiveModelSelection = generated.modelSelection ?? modelSelection;
    const draftGuide: PullRequestReviewGuide = {
      headSha,
      generatedAt: yield* nowIso,
      modelSelection: effectiveModelSelection,
      agent: resolveGuideAgent(effectiveModelSelection, providers),
      stops: normalized.stops,
    };
    const keyId = keyString(key);
    yield* ownership.withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* owns)) return;
        if (Option.isSome(cloudGuides) && (yield* cloudGuides.value.isLinked)) {
          const putResult = yield* cloudGuides.value
            .put(key, draftGuide, {
              localProjectId: input.projectId,
              ...(cloudBaseline?.orgId ? { orgId: cloudBaseline.orgId } : {}),
              ...(cloudBaseline ? { expectedRevision: cloudBaseline.revision } : {}),
            })
            .pipe(Effect.result);
          if (Result.isSuccess(putResult)) {
            yield* clearUnsyncedBaseline(keyId);
            if (putResult.success._tag === "Saved") {
              if (yield* owns) yield* guides.put(key, putResult.success.guide);
              return;
            }
            yield* Effect.logInfo(
              "Skipped publishing stale review guide; kept newer shared guide from D7 Cloud",
              { key: keyId, revision: putResult.success.revision },
            );
            if (putResult.success.guide !== null && (yield* owns)) {
              yield* guides.put(key, putResult.success.guide);
            }
            return;
          }
          yield* Effect.logWarning(
            "Could not store review guide in D7 Cloud; saving locally instead",
            {
              key: keyId,
              reason: putResult.failure.reason,
            },
          );
          yield* recordUnsyncedBaseline(keyId, cloudBaseline?.revision ?? null);
        }
        if (yield* owns) yield* guides.put(key, draftGuide);
      }),
    );
  });

  const failureDetail = (cause: Cause.Cause<unknown>): string => {
    const error = Cause.squash(cause);
    if (error instanceof Error && "detail" in error && typeof error.detail === "string") {
      return error.detail;
    }
    return "The review guide could not be written.";
  };

  const generate: PullRequestReviewGuideService["Service"]["generate"] = Effect.fn(
    "PullRequestReviewGuideService.generate",
  )(function* (input) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new PullRequestOperationError({
            operation: "generateReviewGuide",
            detail: "Could not read the server settings.",
            cause,
          }),
      ),
    );
    if (!settings.reviewGuidesEnabled) {
      return yield* new PullRequestOperationError({
        operation: "generateReviewGuide",
        detail: "Review guides are off. Turn them on in Settings → Source control & issues.",
      });
    }
    const { key, workspaceRoot, identity } = yield* keyFor(input);
    const locator = yield* requireOwnRepository(key, identity);
    const runKey = keyString(key);
    yield* pullRequests.invalidate({ reference: input });
    const [detail, stored] = yield* Effect.all(
      [pullRequests.detail(input), readStored(key, input.projectId)],
      {
        concurrency: "unbounded",
      },
    );
    const currentHeadSha = detail.headSha ?? null;
    if (currentHeadSha === null) {
      return yield* new PullRequestOperationError({
        operation: "generateReviewGuide",
        detail: "This host did not report the pull request's head commit.",
      });
    }
    const running: PullRequestReviewGuideRun = {
      _tag: "Running",
      headSha: currentHeadSha,
      startedAt: yield* nowIso,
    };
    // Claim atomically and re-read the head so stale clicks cannot replace a newer head's run.
    const claimed = yield* ownership.withPermits(1)(
      pullRequests.detail(input).pipe(
        Effect.flatMap((latest) =>
          (latest.headSha ?? null) !== currentHeadSha
            ? Effect.fail(
                new PullRequestOperationError({
                  operation: "generateReviewGuide",
                  detail: "The pull request changed while the guide was starting. Try again.",
                }),
              )
            : Ref.modify(runs, (current) => {
                const existing = current.get(runKey);
                if (existing?._tag === "Running" && existing.headSha === currentHeadSha) {
                  return [existing, current] as const;
                }
                return [running, new Map(current).set(runKey, running)] as const;
              }),
        ),
      ),
    );
    if (claimed !== running) return { guide: stored, run: claimed, currentHeadSha, started: false };

    const owns = Ref.get(runs).pipe(Effect.map((current) => current.get(runKey) === running));
    const finish = (next: PullRequestReviewGuideRun | null) =>
      Ref.update(runs, (current) => {
        if (current.get(runKey) !== running) return current;
        const updated = new Map(current);
        if (next === null) updated.delete(runKey);
        else updated.set(runKey, next);
        return updated;
      });
    // Servers sharing this repository's refs (linked worktrees) must not name the same base ref.
    const runId = yield* random.uuidV4();
    yield* write(input, key, workspaceRoot, locator, detail, currentHeadSha, runId, owns).pipe(
      Effect.andThen(finish(null)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? finish(null)
          : Effect.logWarning("Review guide generation failed", {
              key: runKey,
              cause: Cause.pretty(cause),
            }).pipe(
              Effect.andThen(nowIso),
              Effect.flatMap((failedAt) =>
                finish({
                  _tag: "Failed",
                  headSha: currentHeadSha,
                  failedAt,
                  detail: failureDetail(cause),
                }),
              ),
            ),
      ),
      Effect.forkIn(serviceScope),
    );
    return { guide: stored, run: running, currentHeadSha, started: true };
  });

  return PullRequestReviewGuideService.of({ get, generate });
});

export const layer = Layer.effect(PullRequestReviewGuideService, make);
