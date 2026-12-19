import { ATTACHMENT_UPLOAD_URL_TTL_MS } from "@t3tools/contracts";

export const HUB_UPLOAD_TOKEN_PREFIX = "d7u1.";
export const HUB_ASSET_TOKEN_PREFIX = "d7a1.";
export const HUB_ASSET_URL_TTL_MS = 60 * 60 * 1000;

export interface HubUploadTokenClaims {
  readonly v: 1;
  readonly kind: "upload";
  readonly orgId: string;
  readonly userId: string;
  readonly attachmentId: string;
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly ext: string;
  readonly exp: number;
}

export interface HubAssetTokenClaims {
  readonly v: 1;
  readonly kind: "asset";
  readonly orgId: string;
  readonly userId: string;
  readonly attachmentId: string;
  readonly r2Key: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly disposition: "inline" | "attachment";
  readonly exp: number;
}

const IMAGE_MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
};

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  try {
    const padded = input.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const binary = atob(padded + "=".repeat(padLen));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function hmacSign(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return bytesToBase64Url(new Uint8Array(sig));
}

async function hmacVerify(secret: string, data: string, sig: string): Promise<boolean> {
  const expected = await hmacSign(secret, data);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  }
  return diff === 0;
}

export function attachmentFileExtension(fileName: string): string {
  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx <= 0) return ".bin";
  const ext = fileName.slice(dotIdx).toLowerCase();
  if (ext === ".part" || !/^\.[a-z0-9]{1,10}$/.test(ext)) {
    return ".bin";
  }
  return ext;
}

export function inferAttachmentExtension(input: {
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
}): string {
  if (input.type === "file") {
    return attachmentFileExtension(input.name);
  }
  const normalizedMime = input.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (IMAGE_MIME_TO_EXT[normalizedMime]) {
    return IMAGE_MIME_TO_EXT[normalizedMime]!;
  }
  const fromName = attachmentFileExtension(input.name);
  return fromName === ".bin" ? ".png" : fromName;
}

export function createHubPendingAttachmentId(input: {
  readonly type: "image" | "file";
  readonly ext: string;
}): string {
  const uuid = crypto.randomUUID();
  if (input.type === "file") {
    const bare = input.ext.replace(/^\./, "").toLowerCase();
    const suffix = /^[a-z0-9]{1,10}$/.test(bare) ? bare : "bin";
    return `pending-${uuid}-${suffix}`;
  }
  return `pending-${uuid}`;
}

export function r2AttachmentObjectKey(orgId: string, userId: string, attachmentId: string): string {
  return `attachments/${orgId}/${userId}/${attachmentId}`;
}

export function parseAttachmentUploaderUserId(r2Key: string): string | null {
  if (!r2Key.startsWith("attachments/")) return null;
  const parts = r2Key.split("/");
  if (parts.length < 4) return null;
  const userId = parts[2]?.trim() ?? "";
  return userId.length > 0 ? userId : null;
}

export function safeAssetFilenameSegment(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop()?.trim() || "attachment";
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  return cleaned.length > 0 ? cleaned.slice(0, 120) : "attachment";
}

export async function signHubUploadToken(
  secret: string,
  input: Omit<HubUploadTokenClaims, "v" | "kind" | "exp"> & { readonly nowMs?: number },
): Promise<{ readonly token: string; readonly expiresAt: number; readonly relativeUrl: string }> {
  const expiresAt = (input.nowMs ?? Date.now()) + ATTACHMENT_UPLOAD_URL_TTL_MS;
  const claims: HubUploadTokenClaims = {
    v: 1,
    kind: "upload",
    orgId: input.orgId,
    userId: input.userId,
    attachmentId: input.attachmentId,
    type: input.type,
    name: input.name,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    ext: input.ext,
    exp: expiresAt,
  };
  const payload = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const body = `${HUB_UPLOAD_TOKEN_PREFIX}${payload}`;
  const sig = await hmacSign(secret, body);
  const token = `${body}.${sig}`;
  return {
    token,
    expiresAt,
    relativeUrl: `/api/attachments/upload/${token}`,
  };
}

export async function verifyHubUploadToken(
  secret: string,
  token: string,
): Promise<HubUploadTokenClaims | null> {
  if (!token.startsWith(HUB_UPLOAD_TOKEN_PREFIX)) return null;
  const lastDot = token.lastIndexOf(".");
  if (lastDot <= HUB_UPLOAD_TOKEN_PREFIX.length) return null;
  const body = token.slice(0, lastDot);
  const sig = token.slice(lastDot + 1);
  if (!(await hmacVerify(secret, body, sig))) return null;
  const payloadB64 = body.slice(HUB_UPLOAD_TOKEN_PREFIX.length);
  const bytes = base64UrlToBytes(payloadB64);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<HubUploadTokenClaims>;
    if (
      parsed.v !== 1 ||
      parsed.kind !== "upload" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= Date.now() ||
      typeof parsed.attachmentId !== "string" ||
      typeof parsed.orgId !== "string" ||
      typeof parsed.userId !== "string"
    ) {
      return null;
    }
    return parsed as HubUploadTokenClaims;
  } catch {
    return null;
  }
}

export async function signHubAssetToken(
  secret: string,
  input: Omit<HubAssetTokenClaims, "v" | "kind" | "exp"> & { readonly nowMs?: number },
): Promise<{ readonly token: string; readonly expiresAt: number; readonly relativeUrl: string }> {
  const expiresAt = (input.nowMs ?? Date.now()) + HUB_ASSET_URL_TTL_MS;
  const claims: HubAssetTokenClaims = {
    v: 1,
    kind: "asset",
    orgId: input.orgId,
    userId: input.userId,
    attachmentId: input.attachmentId,
    r2Key: input.r2Key,
    fileName: input.fileName,
    mimeType: input.mimeType,
    disposition: input.disposition,
    exp: expiresAt,
  };
  const payload = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const body = `${HUB_ASSET_TOKEN_PREFIX}${payload}`;
  const sig = await hmacSign(secret, body);
  const token = `${body}.${sig}`;
  const safeName = safeAssetFilenameSegment(input.fileName);
  return {
    token,
    expiresAt,
    relativeUrl: `/api/assets/${token}/${encodeURIComponent(safeName)}`,
  };
}

export async function verifyHubAssetToken(
  secret: string,
  token: string,
): Promise<HubAssetTokenClaims | null> {
  if (!token.startsWith(HUB_ASSET_TOKEN_PREFIX)) return null;
  const lastDot = token.lastIndexOf(".");
  if (lastDot <= HUB_ASSET_TOKEN_PREFIX.length) return null;
  const body = token.slice(0, lastDot);
  const sig = token.slice(lastDot + 1);
  if (!(await hmacVerify(secret, body, sig))) return null;
  const payloadB64 = body.slice(HUB_ASSET_TOKEN_PREFIX.length);
  const bytes = base64UrlToBytes(payloadB64);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<HubAssetTokenClaims>;
    if (
      parsed.v !== 1 ||
      parsed.kind !== "asset" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= Date.now() ||
      typeof parsed.r2Key !== "string" ||
      typeof parsed.orgId !== "string" ||
      typeof parsed.userId !== "string"
    ) {
      return null;
    }
    return parsed as HubAssetTokenClaims;
  } catch {
    return null;
  }
}

export function buildHubAssetResponseHeaders(input: {
  readonly fileName: string;
  readonly mimeType: string;
  readonly disposition: "inline" | "attachment";
}): Headers {
  const headers = new Headers();
  headers.set("Cache-Control", "private, max-age=3600");
  headers.set("X-Content-Type-Options", "nosniff");
  const normalizedMime =
    input.mimeType.split(";", 1)[0]?.trim().toLowerCase() || "application/octet-stream";
  const isXmlOrSvg = /(?:\/xml(?:$|-)|\+xml$)/i.test(normalizedMime);
  const isHtml = normalizedMime === "text/html";
  if (input.disposition === "attachment") {
    const safeAscii = input.fileName.replace(/[^\u0020-\u007e]/g, "_").replace(/["\\]/g, "_");
    headers.set("Content-Disposition", `attachment; filename="${safeAscii}"`);
    headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    headers.set("Content-Type", isHtml || isXmlOrSvg ? "application/octet-stream" : normalizedMime);
    return headers;
  }
  headers.set("Content-Type", isHtml ? "text/html; charset=utf-8" : normalizedMime);
  if (isHtml) {
    headers.set(
      "Content-Security-Policy",
      "sandbox allow-scripts allow-forms allow-popups allow-downloads",
    );
  } else if (isXmlOrSvg) {
    headers.set(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
  }
  return headers;
}

/**
 * Extracts attachment IDs from `orchestration.launchThread` or `orchestration.dispatchCommand`
 * payloads so `WorkspaceHubDO` can materialize them from R2 into `SandboxVmDO` before the turn runs.
 */
export function extractAttachmentIdsFromRpcPayload(payload: unknown): ReadonlyArray<string> {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const candidates: Array<unknown> = [];
  if (Array.isArray(obj.attachments)) candidates.push(...obj.attachments);
  if (obj.message && typeof obj.message === "object") {
    const msg = obj.message as Record<string, unknown>;
    if (Array.isArray(msg.attachments)) candidates.push(...msg.attachments);
  }
  if (obj.initialMessage && typeof obj.initialMessage === "object") {
    const initMsg = obj.initialMessage as Record<string, unknown>;
    if (Array.isArray(initMsg.attachments)) candidates.push(...initMsg.attachments);
  }
  const ids = new Set<string>();
  for (const item of candidates) {
    if (!item || typeof item !== "object") continue;
    const id = (item as Record<string, unknown>).id;
    if (typeof id === "string" && id.trim().length > 0) {
      ids.add(id.trim());
    }
  }
  return [...ids];
}

export function decodeDataUrl(
  dataUrl: string,
): { readonly mimeType: string; readonly bytes: Uint8Array } | null {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl);
  if (!match) return null;
  const mimeType = (match[1] ?? "application/octet-stream").trim();
  const isBase64 = Boolean(match[2]);
  const raw = match[3] ?? "";
  if (isBase64) {
    try {
      const binary = atob(raw);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return { mimeType, bytes };
    } catch {
      return null;
    }
  }
  try {
    return { mimeType, bytes: new TextEncoder().encode(decodeURIComponent(raw)) };
  } catch {
    return null;
  }
}

export function parseAttachmentUuidFromId(attachmentId: string): string | null {
  const match =
    /^[a-z0-9_]+(?:-[a-z0-9_]+)*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-[a-z0-9]{1,10})?$/i.exec(
      attachmentId.trim(),
    );
  return match?.[1]?.toLowerCase() ?? null;
}
