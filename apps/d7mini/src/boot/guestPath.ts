/** Where a folder from this computer goes in Linux. */

export function normalizeGuestPath(path: string): string {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  return `/${parts.join("/")}`;
}

/** A parent that already ends in the folder's name is the folder itself. */
export function hostFolderPath(parentPath: string, folderName: string): string {
  const parent = normalizeGuestPath(parentPath);
  if (parent.endsWith(`/${folderName}`)) return parent;
  return normalizeGuestPath(`${parent}/${folderName}`);
}

export function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

/** Two different folders can share a name, so the second becomes `name-2`. */
export function unusedPath(path: string, isUsed: (path: string) => boolean): string {
  if (!isUsed(path)) return path;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${path}-${suffix}`;
    if (!isUsed(candidate)) return candidate;
  }
}
