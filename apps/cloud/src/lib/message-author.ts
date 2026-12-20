function isSyntheticUserId(
  value: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  const trimmed = value?.trim();
  const cleanId = userId?.trim();
  if (!trimmed || !cleanId) return false;
  if (trimmed === cleanId) return true;
  if (/^(?:gh|gl):\d+$/.test(trimmed)) return true;
  return false;
}

export function formatOrgMemberLabel(input: {
  readonly userId: string;
  readonly displayName?: string | null | undefined;
  readonly username?: string | null | undefined;
  readonly fallbackDisplayName?: string | null | undefined;
  readonly githubLogin?: string | null | undefined;
}): string {
  const primary = input.displayName?.trim();
  if (primary && !isSyntheticUserId(primary, input.userId)) return primary;
  const username = input.username?.trim().replace(/^@+/, "");
  if (username && !isSyntheticUserId(username, input.userId)) return username;
  const secondary = input.fallbackDisplayName?.trim();
  if (secondary && !isSyntheticUserId(secondary, input.userId)) return secondary;
  const login = input.githubLogin?.trim();
  if (login) return login.startsWith("@") ? login : `@${login}`;
  return input.userId.trim() || "user";
}
