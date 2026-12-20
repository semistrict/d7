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

export const MAX_COLLABORATOR_PROMPT_CHARS = 32_000;

const SPOOFED_COLLABORATOR_PREFIX_RE =
  /^\s*\[Collaborator message from [^\r\n]*?\]:[ \t]*(?:\r?\n)?/i;

export function stripCollaboratorPromptPrefix(text: string): string {
  let remaining = text;
  while (true) {
    const match = SPOOFED_COLLABORATOR_PREFIX_RE.exec(remaining);
    if (!match || match[0].length === 0) break;
    remaining = remaining.slice(match[0].length);
  }
  return remaining;
}

export function formatCollaboratorPromptText(input: {
  readonly rawText: string;
  readonly isOwner: boolean;
  readonly displayName: string;
  readonly login?: string | null;
  readonly ownerDisplayName?: string | null;
}): { readonly agentText: string; readonly displayText: string } | null {
  const trimmed = input.rawText.trim();
  if (!trimmed || trimmed.length > MAX_COLLABORATOR_PROMPT_CHARS) {
    return null;
  }
  const displayText = stripCollaboratorPromptPrefix(trimmed).trim();
  if (!displayText || displayText.length > MAX_COLLABORATOR_PROMPT_CHARS) {
    return null;
  }
  if (input.isOwner) {
    return { agentText: displayText, displayText };
  }
  const cleanLogin = input.login?.trim().replace(/^@+/, "");
  const cleanDisplayName =
    input.displayName.trim() || (cleanLogin ? `@${cleanLogin}` : "Collaborator");
  const who = cleanLogin ? `${cleanDisplayName} (@${cleanLogin})` : cleanDisplayName;
  const ownerPart = input.ownerDisplayName?.trim() ? ` (${input.ownerDisplayName.trim()})` : "";
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Model-facing collaborator prompt framing specified by contract.
  const agentText = `[Collaborator message from ${who} — not the thread owner${ownerPart}]:\n${displayText}`;
  return { agentText, displayText };
}
