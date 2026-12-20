import { formatAuthorInitials } from "@t3tools/client-runtime/user-message";
import { useState } from "react";
import { cn } from "~/lib/utils";

export function formatDockyardShortUserId(userId: string | null | undefined): string {
  const trimmed = userId?.trim();
  if (!trimmed) return "pending";
  return trimmed.startsWith("usr_") ? `usr_${trimmed.slice(4, 14)}` : trimmed.slice(0, 14);
}

export function formatDockyardMemberLabel(member: {
  readonly displayName?: string | null | undefined;
  readonly username?: string | null | undefined;
  readonly githubLogin?: string | null | undefined;
  readonly userId?: string | null | undefined;
}): string {
  const displayName = member.displayName?.trim();
  const shortId = member.userId ? formatDockyardShortUserId(member.userId) : null;
  const isPairwisePlaceholder =
    Boolean(displayName) &&
    Boolean(member.userId) &&
    (displayName === member.userId?.trim() ||
      displayName === shortId ||
      displayName ===
        `usr_${(member.userId!.startsWith("usr_") ? member.userId!.slice(4) : member.userId!).slice(0, 8)}`);
  if (displayName && !isPairwisePlaceholder) return displayName;
  const username = member.username?.trim().replace(/^@+/, "");
  if (username) return username;
  const login = member.githubLogin?.trim();
  if (login) return `@${login}`;
  return formatDockyardShortUserId(member.userId);
}

const AVATAR_SIZE_CLASSES = {
  xs: "size-4 text-3xs leading-none",
  sm: "size-5 text-3xs",
  md: "size-7 text-xs",
} as const;

const AVATAR_TONE_CLASSES = {
  primary: "bg-primary/15 text-foreground",
  info: "bg-info/15 text-info-foreground",
} as const;

export function DockyardMemberAvatar({
  displayName,
  avatarUrl,
  size = "sm",
  tone = "primary",
  alt = "",
}: {
  readonly displayName: string;
  readonly avatarUrl?: string | null | undefined;
  readonly size?: keyof typeof AVATAR_SIZE_CLASSES;
  readonly tone?: keyof typeof AVATAR_TONE_CLASSES;
  readonly alt?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImage = Boolean(avatarUrl) && failedSrc !== avatarUrl;
  const sizeClass = AVATAR_SIZE_CLASSES[size];
  if (showImage && avatarUrl) {
    return (
      <img
        src={avatarUrl}
        alt={alt}
        onError={() => setFailedSrc(avatarUrl)}
        className={cn("shrink-0 rounded-full object-cover", sizeClass)}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full font-semibold",
        sizeClass,
        AVATAR_TONE_CLASSES[tone],
      )}
    >
      {formatAuthorInitials(displayName)}
    </span>
  );
}
