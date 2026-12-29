import type { RepositoryIdentity, ThreadEnvMode } from "./environment.ts";
import type { ProjectIconOverride, ProjectScript } from "./project.ts";

export const CLOUD_PROJECT_SYNC_BATCH = 32;

export type CloudProjectCheckoutBindingSource = "auto_repo" | "manual";

export interface CloudProjectCheckout {
  readonly id: string;
  readonly cloudProjectId: string;
  readonly environmentId: string;
  readonly localProjectId: string;
  readonly ownerUserId: string;
  readonly ownerDisplayName: string;
  readonly machineLabel: string | null;
  /** Visible only to the checkout owner so host filesystem paths stay private to their user. */
  readonly workspaceRoot: string | null;
  readonly repoCanonicalKey: string | null;
  readonly repoFullName: string | null;
  readonly defaultBranch: string | null;
  readonly bindingSource: CloudProjectCheckoutBindingSource;
  readonly updatedAt: number;
}

export interface CloudProject {
  readonly id: string;
  readonly orgId: string;
  readonly title: string;
  readonly description: string;
  readonly repoCanonicalKey: string | null;
  readonly repoFullName: string | null;
  readonly defaultBranch: string | null;
  readonly remoteUrl: string | null;
  readonly projectIcon: ProjectIconOverride | null;
  readonly faviconDataUrl?: string | null;
  readonly scripts: ReadonlyArray<ProjectScript>;
  readonly defaultThreadEnvMode: ThreadEnvMode | null;
  readonly archivedAt: number | null;
  readonly createdByUserId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly syncRevision?: number;
  readonly checkouts: ReadonlyArray<CloudProjectCheckout>;
}

export interface CloudProjectCreateInput {
  readonly title: string;
  readonly description?: string | undefined;
  readonly repoCanonicalKey?: string | null | undefined;
  readonly repoFullName?: string | null | undefined;
  readonly defaultBranch?: string | null | undefined;
  readonly remoteUrl?: string | null | undefined;
  readonly projectIcon?: ProjectIconOverride | null | undefined;
  readonly faviconDataUrl?: string | null | undefined;
  readonly scripts?: ReadonlyArray<ProjectScript> | undefined;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null | undefined;
}

export interface CloudProjectUpdatePatch {
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly repoCanonicalKey?: string | null | undefined;
  readonly repoFullName?: string | null | undefined;
  readonly defaultBranch?: string | null | undefined;
  readonly remoteUrl?: string | null | undefined;
  readonly projectIcon?: ProjectIconOverride | null | undefined;
  readonly faviconDataUrl?: string | null | undefined;
  readonly scripts?: ReadonlyArray<ProjectScript> | undefined;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null | undefined;
  readonly archived?: boolean | undefined;
}

export interface CloudProjectCheckoutBindInput {
  readonly environmentId: string;
  readonly localProjectId: string;
  readonly machineLabel?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly repoCanonicalKey?: string | null | undefined;
  readonly repoFullName?: string | null | undefined;
  readonly defaultBranch?: string | null | undefined;
}

export interface CloudProjectMachineCheckoutInput {
  readonly localProjectId: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repoCanonicalKey: string | null;
  readonly repoFullName: string | null;
  readonly remoteUrl: string | null;
  readonly defaultBranch: string | null;
  readonly projectIcon: ProjectIconOverride | null;
  readonly faviconDataUrl?: string | null | undefined;
  readonly scripts: ReadonlyArray<ProjectScript>;
  readonly defaultThreadEnvMode: ThreadEnvMode | null;
  readonly archived: boolean;
}

export function cloudProjectCheckoutId(
  cloudProjectId: string,
  environmentId: string,
  localProjectId: string,
): string {
  return `${cloudProjectId}:${environmentId}:${localProjectId}`;
}

export function normalizeCloudProjectRepoSlug(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;
  value = value.replace(/\.git$/i, "").replace(/\/+$/, "");
  const sshMatch = /^[^@\s]+@[^:\s]+:(.+)$/.exec(value);
  if (sshMatch?.[1]) {
    value = sshMatch[1];
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    value = value.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, "");
  }
  const segments = value
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length < 2) return null;
  return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
}

export function normalizeCloudProjectRepoKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;
  value = value.replace(/\.git$/i, "").replace(/\/+$/, "");
  const sshMatch = /^[^@\s]+@([^:\s]+):(.+)$/.exec(value);
  if (sshMatch?.[1] && sshMatch[2]) {
    const host = sshMatch[1].trim().toLowerCase();
    const path = sshMatch[2].replace(/^\/+/, "").toLowerCase();
    return host && path ? `${host}/${path}` : null;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      const host = parsed.host.toLowerCase();
      const path = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();
      return host && path ? `${host}/${path}` : null;
    } catch {
      return null;
    }
  }
  const lowered = value.toLowerCase().replace(/^\/+/, "");
  if (!lowered.includes("/")) return null;
  return lowered;
}

export function cloudProjectRepoInfoFromIdentity(identity: RepositoryIdentity | null | undefined): {
  readonly repoCanonicalKey: string | null;
  readonly repoFullName: string | null;
  readonly remoteUrl: string | null;
} {
  if (!identity) {
    return { repoCanonicalKey: null, repoFullName: null, remoteUrl: null };
  }
  const rawCanonical = identity.origin?.canonicalKey ?? identity.canonicalKey;
  const repoCanonicalKey = normalizeCloudProjectRepoKey(rawCanonical);
  const rawSlug =
    identity.owner && identity.name
      ? `${identity.owner}/${identity.name}`
      : (identity.origin?.displayName ??
        identity.displayName ??
        identity.origin?.remoteUrl ??
        identity.locator?.remoteUrl);
  const repoFullName = normalizeCloudProjectRepoSlug(rawSlug);
  const remoteUrl = identity.origin?.remoteUrl ?? identity.locator?.remoteUrl ?? null;
  return { repoCanonicalKey, repoFullName, remoteUrl };
}
