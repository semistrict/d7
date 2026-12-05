export type LogLevel = "info" | "warn" | "error";

export interface HubActivityEntry {
  readonly id?: number;
  readonly ts: number;
  readonly level: LogLevel;
  readonly event: string;
  readonly ok: boolean;
  readonly threadId: string | null;
  readonly projectId: string | null;
  readonly sandboxId: string | null;
  readonly rpcMethod: string | null;
  readonly commandType: string | null;
  readonly durationMs: number | null;
  readonly error: string | null;
  readonly detailJson: string | null;
}

export interface ExtractedOtlpSpan {
  readonly name: string;
  readonly isError: boolean;
  readonly isSlow: boolean;
  readonly durationMs: number | null;
  readonly statusMessage: string | null;
  readonly traceId: string | null;
  readonly spanId: string | null;
  readonly attributes: Record<string, string | number | boolean>;
  readonly exceptionMessage: string | null;
  readonly exceptionType: string | null;
}

const SENSITIVE_KEY_RE =
  /(?:token|secret|password|passwd|cookie|authorization|api[-_]?key|credential|private[-_]?key|prompt|body|content|text|message|diff|patch|stdin|stdout|stderr|dataurl)/i;

const SILENT_RPC_METHODS = new Set([
  "server.probe",
  "server.subscribeResourceTelemetry",
  "subscribeResourceTelemetry",
  "terminal.write",
  "terminal.resize",
]);

const MAX_LOG_STRING_LEN = 1800;
const MAX_ATTR_STRING_LEN = 300;
const SLOW_CLIENT_SPAN_MS = 2_000;
const MAX_OTLP_SPANS_PER_BATCH = 25;

export function truncateText(value: string, maxLen = MAX_LOG_STRING_LEN): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen)}…`;
}

function cleanLogFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (typeof v === "string") {
      out[k] = truncateText(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function emitLog(
  level: LogLevel,
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const payload = JSON.stringify({
    event,
    level,
    ts: Date.now(),
    ...cleanLogFields(fields),
  });
  if (level === "error") {
    console.error(payload);
  } else if (level === "warn") {
    console.warn(payload);
  } else {
    console.log(payload);
  }
}

function readString(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

export function summarizeRpcForLog(
  tag: string,
  payload: unknown,
): {
  readonly commandType: string | null;
  readonly threadId: string | null;
  readonly projectId: string | null;
  readonly cwd: string | null;
  readonly detail: Record<string, unknown> | null;
} {
  if (!payload || typeof payload !== "object") {
    return { commandType: null, threadId: null, projectId: null, cwd: null, detail: null };
  }
  const obj = payload as Record<string, unknown>;
  const commandType = tag === "orchestration.dispatchCommand" ? readString(obj, "type") : null;
  const threadId =
    readString(obj, "threadId") ?? readString(obj, "targetThreadId") ?? readString(obj, "id");
  const projectId = readString(obj, "projectId");
  const cwd = readString(obj, "cwd") ?? readString(obj, "workspaceRoot");

  const detail: Record<string, unknown> = {};
  const terminalId = readString(obj, "terminalId");
  if (terminalId) detail.terminalId = terminalId;
  const action = readString(obj, "action");
  if (action) detail.action = action;
  const branch = readString(obj, "branch");
  if (branch) detail.branch = branch;
  const provider = readString(obj, "provider");
  if (provider) detail.provider = provider;
  if (obj.modelSelection && typeof obj.modelSelection === "object") {
    const ms = obj.modelSelection as Record<string, unknown>;
    const msProvider = readString(ms, "provider");
    const msModel = readString(ms, "model");
    if (msProvider) detail.modelProvider = msProvider;
    if (msModel) detail.model = msModel;
  }
  if (cwd) detail.cwd = truncateText(cwd, 200);

  return {
    commandType,
    threadId,
    projectId,
    cwd,
    detail: Object.keys(detail).length > 0 ? detail : null,
  };
}

export function shouldLogRpcSuccess(tag: string, commandType: string | null): boolean {
  if (SILENT_RPC_METHODS.has(tag)) return false;
  if (tag === "orchestration.dispatchCommand") {
    return Boolean(commandType);
  }
  return (
    tag === "orchestration.launchThread" ||
    tag === "orchestration.subscribeThread" ||
    tag === "orchestration.getThread" ||
    tag === "orchestration.subscribeShell" ||
    tag === "orchestration.getFullThreadDiff" ||
    tag === "orchestration.getTurnDiff" ||
    tag.startsWith("projects.") ||
    tag.startsWith("terminal.") ||
    tag.startsWith("git.") ||
    tag.startsWith("vcs.") ||
    tag.startsWith("pullRequests.") ||
    tag.startsWith("settings.") ||
    tag.startsWith("keybindings.") ||
    tag.startsWith("scheduledTasks.") ||
    tag.startsWith("auth.") ||
    tag.startsWith("providers.") ||
    tag.startsWith("preview.") ||
    tag === "assets.createUrl"
  );
}

export function extractThreadIdFromPathname(pathname: string): string | null {
  const m =
    /^\/api\/(?:orchestration|dockyard)\/threads\/([^/]+)/.exec(pathname) ??
    /^\/threads\/([^/]+)/.exec(pathname);
  if (!m?.[1]) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

interface OtlpAnyValue {
  readonly stringValue?: string;
  readonly intValue?: string | number;
  readonly doubleValue?: number;
  readonly boolValue?: boolean;
}

interface OtlpKeyValue {
  readonly key?: string;
  readonly value?: OtlpAnyValue;
}

function decodeOtlpAnyValue(val: OtlpAnyValue | undefined): string | number | boolean | null {
  if (!val || typeof val !== "object") return null;
  if (typeof val.stringValue === "string") return val.stringValue;
  if (typeof val.boolValue === "boolean") return val.boolValue;
  if (typeof val.doubleValue === "number" && Number.isFinite(val.doubleValue)) {
    return val.doubleValue;
  }
  if (typeof val.intValue === "number" && Number.isFinite(val.intValue)) {
    return val.intValue;
  }
  if (typeof val.intValue === "string" && val.intValue.trim()) {
    const parsed = Number(val.intValue);
    return Number.isFinite(parsed) ? parsed : val.intValue;
  }
  return null;
}

function sanitizeOtlpAttributes(
  attrs: ReadonlyArray<OtlpKeyValue> | undefined,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!Array.isArray(attrs)) return out;
  let count = 0;
  for (const kv of attrs) {
    if (count >= 20) break;
    const key = typeof kv?.key === "string" ? kv.key.trim() : "";
    if (!key) continue;
    // Always preserve error/exception/url/http/rpc/t3code diagnostic keys while filtering secrets.
    const isSafeDiagnosticKey =
      key.startsWith("error.") ||
      key.startsWith("exception.") ||
      key.startsWith("http.") ||
      key.startsWith("rpc.") ||
      key.startsWith("t3code.") ||
      key.startsWith("url.");
    if (!isSafeDiagnosticKey && SENSITIVE_KEY_RE.test(key)) continue;
    const decoded = decodeOtlpAnyValue(kv.value);
    if (decoded === null) continue;
    out[key] = typeof decoded === "string" ? truncateText(decoded, MAX_ATTR_STRING_LEN) : decoded;
    count++;
  }
  return out;
}

function computeSpanDurationMs(startNano: unknown, endNano: unknown): number | null {
  if (
    (typeof startNano !== "string" && typeof startNano !== "number") ||
    (typeof endNano !== "string" && typeof endNano !== "number")
  ) {
    return null;
  }
  try {
    const diff = BigInt(endNano) - BigInt(startNano);
    if (diff < 0n) return 0;
    return Number(diff / 1_000_000n);
  } catch {
    return null;
  }
}

export function extractOtlpSpans(body: unknown): ReadonlyArray<ExtractedOtlpSpan> {
  if (!body || typeof body !== "object") return [];
  const root = body as { resourceSpans?: ReadonlyArray<Record<string, unknown>> };
  if (!Array.isArray(root.resourceSpans)) return [];

  const results: Array<ExtractedOtlpSpan> = [];
  for (const rs of root.resourceSpans) {
    const scopeSpans = Array.isArray(rs?.scopeSpans)
      ? (rs.scopeSpans as ReadonlyArray<Record<string, unknown>>)
      : [];
    for (const ss of scopeSpans) {
      const spans = Array.isArray(ss?.spans)
        ? (ss.spans as ReadonlyArray<Record<string, unknown>>)
        : [];
      for (const span of spans) {
        if (results.length >= MAX_OTLP_SPANS_PER_BATCH) return results;
        const name = typeof span?.name === "string" ? span.name : "unknown";
        const status =
          span?.status && typeof span.status === "object"
            ? (span.status as { code?: number | string; message?: string })
            : null;
        const statusCode = status?.code;
        const statusIsError =
          statusCode === 2 || statusCode === "STATUS_CODE_ERROR" || statusCode === "ERROR";
        const statusMessage =
          typeof status?.message === "string" && status.message.trim()
            ? truncateText(status.message.trim(), 600)
            : null;

        let exceptionMessage: string | null = null;
        let exceptionType: string | null = null;
        const events = Array.isArray(span?.events)
          ? (span.events as ReadonlyArray<Record<string, unknown>>)
          : [];
        for (const ev of events) {
          const evAttrs = sanitizeOtlpAttributes(ev?.attributes as ReadonlyArray<OtlpKeyValue>);
          if (
            ev?.name === "exception" ||
            evAttrs["exception.message"] ||
            evAttrs["error.message"]
          ) {
            const msg = evAttrs["exception.message"] ?? evAttrs["error.message"];
            const typ = evAttrs["exception.type"] ?? evAttrs["error.type"];
            if (typeof msg === "string" && !exceptionMessage) exceptionMessage = msg;
            if (typeof typ === "string" && !exceptionType) exceptionType = typ;
          }
        }

        const attributes = sanitizeOtlpAttributes(span?.attributes as ReadonlyArray<OtlpKeyValue>);
        const hasErrorAttr =
          Boolean(attributes["error.message"]) ||
          Boolean(attributes["error.type"]) ||
          Boolean(attributes["exception.message"]) ||
          attributes["error"] === true;
        const isError = statusIsError || Boolean(exceptionMessage) || hasErrorAttr;
        const durationMs = computeSpanDurationMs(span?.startTimeUnixNano, span?.endTimeUnixNano);
        const isSlow = durationMs !== null && durationMs >= SLOW_CLIENT_SPAN_MS;

        if (!isError && !isSlow) continue;

        results.push({
          name: truncateText(name, 160),
          isError,
          isSlow,
          durationMs,
          statusMessage,
          traceId: typeof span?.traceId === "string" ? span.traceId : null,
          spanId: typeof span?.spanId === "string" ? span.spanId : null,
          attributes,
          exceptionMessage,
          exceptionType,
        });
      }
    }
  }
  return results;
}
