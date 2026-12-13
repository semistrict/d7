import { useMemo } from "react";

export function createURL(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  if (typeof window === "undefined") return `/mobile${normalized}`;
  return `${window.location.origin}/mobile${normalized === "/" ? "" : normalized}`;
}

export async function getInitialURL(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  return window.location.href;
}

export function clearInitialURL(): void {}

export async function canOpenURL(url: string): Promise<boolean> {
  return /^https?:|^mailto:|^tel:/i.test(url);
}

export async function openURL(url: string): Promise<boolean> {
  if (typeof window === "undefined") return false;
  window.open(url, "_blank", "noopener,noreferrer");
  return true;
}

export async function openSettings(): Promise<void> {}

export function addEventListener(
  _type: string,
  _listener: (event: { url: string }) => void,
): { remove: () => void } {
  return { remove: () => {} };
}

export function useURL(): string | null {
  return useMemo(() => (typeof window === "undefined" ? null : window.location.href), []);
}

export function parse(url: string) {
  try {
    const parsed = new URL(
      url,
      typeof window === "undefined" ? "https://localhost" : window.location.origin,
    );
    const queryParams: Record<string, string> = {};
    parsed.searchParams.forEach((value, key) => {
      queryParams[key] = value;
    });
    return {
      scheme: parsed.protocol.replace(/:$/, ""),
      hostname: parsed.hostname,
      path: parsed.pathname,
      queryParams,
    };
  } catch {
    return { scheme: null, hostname: null, path: null, queryParams: {} };
  }
}
