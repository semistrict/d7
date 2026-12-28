import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

const SUBMODULE_MIRRORS_DIR = "submodule-mirrors";
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const COMMIT_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

const isGitMetadataSegment = (segment: string): boolean =>
  segment.replace(/[. ]+$/, "").toLowerCase() === ".git";

export const isSafeSubmoduleName = (name: string): boolean =>
  name !== "" &&
  !CONTROL_CHARS.test(name) &&
  !name.includes("\\") &&
  !name.startsWith("/") &&
  !name.endsWith("/") &&
  !name
    .split("/")
    .some(
      (segment) =>
        segment === "" || segment === "." || segment === ".." || isGitMetadataSegment(segment),
    );

export const isRelativeSubmoduleUrl = (rawUrl: string): boolean =>
  rawUrl.startsWith("./") || rawUrl.startsWith("../");

export const resolveRelativeSubmoduleUrl = (
  baseUrl: string | null,
  rawUrl: string,
  pathService: Path.Path,
  repoRoot?: string,
): string | null => {
  if (!isRelativeSubmoduleUrl(rawUrl)) {
    return rawUrl;
  }
  if (baseUrl === null) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(baseUrl)) {
    try {
      const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
      return new URL(rawUrl, base).toString();
    } catch {
      return null;
    }
  }
  if (/^[^/\\]+:/.test(baseUrl) && !/^[a-zA-Z]:[/\\]/.test(baseUrl)) {
    const colon = baseUrl.indexOf(":");
    const hostPrefix = baseUrl.slice(0, colon + 1);
    const repoPath = baseUrl.slice(colon + 1);
    const absolute = repoPath.startsWith("/");
    const segments = repoPath.split("/").filter((segment) => segment !== "" && segment !== ".");
    for (const segment of rawUrl.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (segments.pop() === undefined && !absolute) return null;
      } else {
        segments.push(segment);
      }
    }
    if (absolute) return `${hostPrefix}/${segments.join("/")}`;
    return segments.length === 0 ? null : `${hostPrefix}${segments.join("/")}`;
  }
  const resolvedBase = repoRoot !== undefined ? pathService.resolve(repoRoot, baseUrl) : baseUrl;
  return pathService.resolve(resolvedBase, rawUrl);
};

const mirrorSlug = (url: string): string => {
  const trimmed = url.replace(/[\\/]+$/, "").replace(/\.git$/i, "");
  const tail =
    trimmed
      .split(/[/:\\]/)
      .filter(Boolean)
      .at(-1) ?? "submodule";
  return (
    tail
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "submodule"
  );
};

const moduleChainSegments = (moduleChain: ReadonlyArray<string>): ReadonlyArray<string> | null => {
  if (moduleChain.length === 0) return null;
  const segments: Array<string> = [];
  for (const name of moduleChain) {
    if (!isSafeSubmoduleName(name)) return null;
    segments.push("modules", ...name.split("/"));
  }
  return segments;
};

interface SubmoduleMirrorGitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface EnsureSubmoduleMirrorInput<E> {
  readonly commonDir: string;
  readonly url: string;
  readonly commit: string;
  readonly localCloneGitDirs?: ReadonlyArray<string> | undefined;
  readonly fetchUnpushedFromLocal?: boolean | undefined;
  readonly progress?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly runGit: (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly allowNonZeroExit?: boolean;
    readonly transfer?: boolean;
  }) => Effect.Effect<SubmoduleMirrorGitResult, E>;
}

/**
 * Shared bare-mirror manager for worktree and handoff submodule clones. Each mirror lives under
 * `<commonDir>/submodule-mirrors` with pruning disabled so borrowing worktrees keep their objects.
 */
export const makeSubmoduleMirrors = Effect.fn("SubmoduleMirrors.make")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* KeyedLock.make<string>();

  const mirrorPath = (commonDir: string, url: string) =>
    Effect.map(digest.digest(Digest.sha256, new TextEncoder().encode(url)), (hash) =>
      pathService.join(
        commonDir,
        SUBMODULE_MIRRORS_DIR,
        `${mirrorSlug(url)}-${Hex.encode(hash).slice(0, 16)}`,
      ),
    );

  const collectLocalGitDirs = Effect.fn("SubmoduleMirrors.collectLocalGitDirs")(function* (input: {
    readonly commonDir: string;
    readonly moduleChain: ReadonlyArray<string>;
    readonly legacyMirrorName?: string | undefined;
  }) {
    const relSegments = moduleChainSegments(input.moduleChain);
    const candidates: Array<string> = [];

    if (relSegments !== null) {
      candidates.push(pathService.join(input.commonDir, ...relSegments));
      const worktreesDir = pathService.join(input.commonDir, "worktrees");
      const worktreeNames = yield* fileSystem
        .readDirectory(worktreesDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const worktreeName of worktreeNames) {
        candidates.push(pathService.join(worktreesDir, worktreeName, ...relSegments));
      }
    }

    if (input.legacyMirrorName !== undefined && isSafeSubmoduleName(input.legacyMirrorName)) {
      candidates.push(
        pathService.join(
          input.commonDir,
          SUBMODULE_MIRRORS_DIR,
          ...input.legacyMirrorName.split("/"),
        ),
      );
    }

    const existing: Array<string> = [];
    for (const candidate of candidates) {
      const hasHead = yield* fileSystem
        .exists(pathService.join(candidate, "HEAD"))
        .pipe(Effect.orElseSucceed(() => false));
      const hasObjects =
        hasHead &&
        (yield* fileSystem
          .exists(pathService.join(candidate, "objects"))
          .pipe(Effect.orElseSucceed(() => false)));
      if (hasObjects) {
        existing.push(candidate);
      }
    }
    return existing;
  });

  const ensure = Effect.fn("SubmoduleMirrors.ensure")(function* <E>(
    input: EnsureSubmoduleMirrorInput<E>,
  ): Effect.fn.Return<string, E | PlatformError.PlatformError> {
    const mirrorsRoot = pathService.join(input.commonDir, SUBMODULE_MIRRORS_DIR);
    const mirrorDir = yield* mirrorPath(input.commonDir, input.url);
    const validCommit = COMMIT_OID.test(input.commit);
    const transferFlags = [
      ...(input.quiet === true ? ["--quiet"] : []),
      ...(input.progress === true ? ["--progress"] : []),
    ];

    const mirrorReady = () =>
      fileSystem
        .exists(pathService.join(mirrorDir, "HEAD"))
        .pipe(Effect.orElseSucceed(() => false));

    const hasCommit = (repoDir: string) =>
      !validCommit
        ? Effect.succeed(false)
        : input
            .runGit({
              operation: "SubmoduleMirrors.hasCommit",
              cwd: repoDir,
              args: ["--git-dir", repoDir, "cat-file", "-e", `${input.commit}^{commit}`],
              allowNonZeroExit: true,
            })
            .pipe(Effect.map((result) => result.exitCode === 0));

    // Fast path: mirror already exists and has the commit, so skip locking and network.
    if ((yield* mirrorReady()) && (yield* hasCommit(mirrorDir))) {
      return mirrorDir;
    }

    return yield* lock.withLock(
      mirrorDir,
      Effect.gen(function* () {
        let justCloned = false;
        if (!(yield* mirrorReady())) {
          yield* fileSystem.makeDirectory(mirrorsRoot, { recursive: true });
          const partialDir = `${mirrorDir}.partial-${yield* random.uuidV4()}`;
          const seedDir = (input.localCloneGitDirs ?? []).find((dir) => dir !== mirrorDir);
          yield* Effect.gen(function* () {
            yield* input.runGit({
              operation: "SubmoduleMirrors.clone",
              cwd: mirrorsRoot,
              args: [
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "init.templateDir=",
                "clone",
                "--mirror",
                "--template=",
                ...transferFlags,
                ...(seedDir !== undefined ? ["--reference-if-able", seedDir, "--dissociate"] : []),
                "--",
                input.url,
                partialDir,
              ],
              transfer: true,
            });
            // Borrowers read objects via alternates, so the mirror must never prune objects or refs.
            yield* input.runGit({
              operation: "SubmoduleMirrors.configurePrune",
              cwd: partialDir,
              args: ["--git-dir", partialDir, "config", "gc.pruneExpire", "never"],
            });
            yield* input.runGit({
              operation: "SubmoduleMirrors.configureAutoGc",
              cwd: partialDir,
              args: ["--git-dir", partialDir, "config", "gc.auto", "0"],
            });
            yield* input.runGit({
              operation: "SubmoduleMirrors.configureFetchPrune",
              cwd: partialDir,
              args: ["--git-dir", partialDir, "config", "fetch.prune", "false"],
            });
            yield* fileSystem
              .rename(partialDir, mirrorDir)
              .pipe(
                Effect.catch((renameError) =>
                  mirrorReady().pipe(
                    Effect.flatMap((exists) =>
                      exists
                        ? fileSystem.remove(partialDir, { recursive: true }).pipe(Effect.ignore)
                        : Effect.fail(renameError),
                    ),
                  ),
                ),
              );
            justCloned = true;
          }).pipe(
            Effect.onError(() =>
              fileSystem.remove(partialDir, { recursive: true }).pipe(Effect.ignore),
            ),
          );
        }

        if (!validCommit || (yield* hasCommit(mirrorDir))) {
          return mirrorDir;
        }

        // Unpushed submodule commits live only in existing checkouts; copy into a private local ref.
        if (input.fetchUnpushedFromLocal === true) {
          for (const cloneDir of input.localCloneGitDirs ?? []) {
            if (cloneDir === mirrorDir) continue;
            if (!(yield* hasCommit(cloneDir))) continue;
            yield* input
              .runGit({
                operation: "SubmoduleMirrors.fetchLocalCommit",
                cwd: mirrorDir,
                args: [
                  "--git-dir",
                  mirrorDir,
                  "-c",
                  "core.hooksPath=/dev/null",
                  "fetch",
                  "--no-prune",
                  "--upload-pack=git -c uploadpack.allowAnySHA1InWant=true upload-pack",
                  "--",
                  cloneDir,
                  `${input.commit}:refs/local/${input.commit}`,
                ],
                allowNonZeroExit: true,
              })
              .pipe(Effect.ignore);
            if (yield* hasCommit(mirrorDir)) {
              return mirrorDir;
            }
          }
        }

        if (!justCloned) {
          yield* input.runGit({
            operation: "SubmoduleMirrors.fetchOrigin",
            cwd: mirrorDir,
            args: [
              "--git-dir",
              mirrorDir,
              "-c",
              "core.hooksPath=/dev/null",
              "fetch",
              "--no-prune",
              ...transferFlags,
              "origin",
            ],
            allowNonZeroExit: true,
            transfer: true,
          });
          if (yield* hasCommit(mirrorDir)) {
            return mirrorDir;
          }
        }

        // Rewritten or unreferenced upstream commits require fetching by OID directly.
        yield* input.runGit({
          operation: "SubmoduleMirrors.fetchCommit",
          cwd: mirrorDir,
          args: [
            "--git-dir",
            mirrorDir,
            "-c",
            "core.hooksPath=/dev/null",
            "fetch",
            "--no-prune",
            ...transferFlags,
            "origin",
            input.commit,
          ],
          allowNonZeroExit: true,
          transfer: true,
        });

        return mirrorDir;
      }),
    );
  });

  return { collectLocalGitDirs, ensure };
});
