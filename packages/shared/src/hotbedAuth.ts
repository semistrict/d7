export interface HotbedControllerAuth {
  readonly origin: string;
  readonly token: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isAllowedHotbedControllerUrl(url: URL): boolean {
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return true;
  return false;
}

export function normalizeHotbedControllerOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return isAllowedHotbedControllerUrl(parsed) ? parsed.origin : null;
  } catch {
    return null;
  }
}

export function hotbedControllerForDockyardOrigin(dockyardOrigin: string): string | undefined {
  try {
    const parsed = new URL(dockyardOrigin);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    const match = /^(?:[^.]+\.)?d7\.([^.].*)$/i.exec(parsed.hostname);
    const suffix = match?.[1];
    if (!suffix || suffix.endsWith(".")) return undefined;
    const hotbed = new URL(parsed.origin);
    hotbed.hostname = `hotbed.${suffix}`;
    return hotbed.origin;
  } catch {
    return undefined;
  }
}

export function parseHotbedTokenJson(stdout: string): HotbedControllerAuth | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  const payload =
    record.ok === true && record.data && typeof record.data === "object"
      ? (record.data as Record<string, unknown>)
      : record;
  const origin = normalizeHotbedControllerOrigin(
    typeof payload.controller === "string" ? payload.controller : undefined,
  );
  const token = typeof payload.token === "string" ? payload.token.trim() : "";
  if (!origin || !token || /[\s\x00-\x1f\x7f]/.test(token)) return null;
  return { origin, token };
}

export function safeUrlOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    return parsed.origin === "null" ? null : parsed.origin;
  } catch {
    return null;
  }
}

export function isLikelyHotbedOrigin(
  requestUrl: string,
  configuredController?: string | null,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return false;
  }
  const configuredOrigin = normalizeHotbedControllerOrigin(configuredController);
  if (configuredOrigin !== null && parsed.origin === configuredOrigin) return true;
  return parsed.protocol === "https:" && parsed.hostname.toLowerCase().startsWith("hotbed.");
}

function readHeader(
  headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>,
  lowerName: string,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lowerName) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  }
  return undefined;
}

export function shouldAttachHotbedAuthHeader(input: {
  readonly requestUrl: string;
  readonly controllerOrigin: string;
  readonly method?: string | undefined;
  readonly isMainFrameNavigation: boolean;
  readonly frameOrigin?: string | null | undefined;
  readonly headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;
}): boolean {
  const controllerOrigin = normalizeHotbedControllerOrigin(input.controllerOrigin);
  if (controllerOrigin === null) return false;
  if (safeUrlOrigin(input.requestUrl) !== controllerOrigin) return false;

  if (readHeader(input.headers, "authorization") !== undefined) return false;

  const method = (input.method ?? "GET").toUpperCase();
  const safeNavigationMethod = method === "GET" || method === "HEAD";

  const originHeader = readHeader(input.headers, "origin")?.trim();
  if (originHeader !== undefined && originHeader !== "") {
    if (originHeader !== controllerOrigin) return false;
  }

  const secFetchSite = readHeader(input.headers, "sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite !== undefined && secFetchSite !== "") {
    if (input.isMainFrameNavigation) {
      if (secFetchSite === "none" || secFetchSite === "same-origin") {
        // Allowed
      } else if (
        (secFetchSite === "same-site" || secFetchSite === "cross-site") &&
        safeNavigationMethod
      ) {
        // Top-level GET/HEAD navigation into Hotbed Cockpit (e.g. clicking a link)
      } else {
        return false;
      }
    } else if (secFetchSite !== "same-origin") {
      return false;
    }
  }

  const refererHeader = readHeader(input.headers, "referer")?.trim();
  const refererOrigin = refererHeader ? safeUrlOrigin(refererHeader) : null;

  if (!input.isMainFrameNavigation) {
    if (input.frameOrigin !== undefined && input.frameOrigin !== controllerOrigin) {
      return false;
    }
    if (refererHeader && refererOrigin !== controllerOrigin) {
      return false;
    }
    return true;
  }

  if (!safeNavigationMethod) {
    if (
      input.frameOrigin !== undefined &&
      input.frameOrigin !== null &&
      input.frameOrigin !== controllerOrigin
    ) {
      return false;
    }
    if (refererHeader && refererOrigin !== controllerOrigin) {
      return false;
    }
  }

  return true;
}
