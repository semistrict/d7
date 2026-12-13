export interface SharingOptions {
  mimeType?: string;
  dialogTitle?: string;
  UTI?: string;
}

export interface SharePayload {
  value: string;
  shareType?: string;
  mimeType?: string;
}

export interface ResolvedSharePayload extends SharePayload {
  contentUri?: string;
  contentMimeType?: string;
}

export async function isAvailableAsync(): Promise<boolean> {
  return typeof navigator !== "undefined" && typeof navigator.share === "function";
}

export async function shareAsync(url: string, options?: SharingOptions): Promise<void> {
  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    await navigator.share({ title: options?.dialogTitle, url });
    return;
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function getSharedPayloads(): SharePayload[] {
  return [];
}

export async function getResolvedSharedPayloadsAsync(): Promise<ResolvedSharePayload[]> {
  return [];
}

export function clearSharedPayloads(): void {}
