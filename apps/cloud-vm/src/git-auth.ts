/** The GitHub token for a repository (`owner/name`), or null if it is to be read without one. */
export type GitHubTokenLookup = (repository: string) => Promise<string | null>;

/**
 * Headers for a request that the guest's git makes. They are added on the host, so that no program in the
 * guest can read the token.
 */
export async function authorizeGitHub(
  url: URL,
  lookups: Iterable<GitHubTokenLookup>,
): Promise<Record<string, string> | undefined> {
  if (url.origin !== "https://github.com") return undefined;
  const repository = /^\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.pathname)?.[1];
  if (!repository) return undefined;
  for (const lookup of lookups) {
    const token = await lookup(repository);
    if (token) return { Authorization: `Basic ${btoa(`x-access-token:${token}`)}` };
  }
  return undefined;
}
