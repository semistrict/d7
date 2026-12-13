export const WebBrowserResultType = {
  CANCEL: "cancel",
  DISMISS: "dismiss",
  OPENED: "opened",
  LOCKED: "locked",
} as const;

export async function openBrowserAsync(url: string) {
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
  return { type: WebBrowserResultType.OPENED };
}

export async function openAuthSessionAsync(url: string) {
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
  return { type: WebBrowserResultType.CANCEL };
}

export async function maybeCompleteAuthSession() {
  return { type: "failed" };
}

export async function dismissBrowser(): Promise<void> {}
