import { formatAuthorInitials } from "@t3tools/client-runtime/user-message";
import { useState } from "react";
import { cn } from "~/lib/utils";

export function formatDockyardMemberLabel(member: {
  readonly displayName?: string | null | undefined;
  readonly login?: string | null | undefined;
  readonly username?: string | null | undefined;
  readonly githubLogin?: string | null | undefined;
  readonly userId?: string | null | undefined;
}): string {
  const displayName = member.displayName?.trim();
  if (displayName) return displayName;
  const login = member.login?.trim().replace(/^@+/, "");
  if (login) return `@${login}`;
  const username = member.username?.trim().replace(/^@+/, "");
  if (username) return `@${username}`;
  const githubLogin = member.githubLogin?.trim().replace(/^@+/, "");
  if (githubLogin) return `@${githubLogin}`;
  const userId = member.userId?.trim();
  return userId || "member";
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
