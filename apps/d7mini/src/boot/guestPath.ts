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
export async function unusedPath(
  path: string,
  isUsed: (path: string) => Promise<boolean>,
): Promise<string> {
  let candidate = path;
  for (let suffix = 2; await isUsed(candidate); suffix += 1) candidate = `${path}-${suffix}`;
  return candidate;
}
