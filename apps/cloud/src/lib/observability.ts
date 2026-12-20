export type LogLevel = "info" | "warn" | "error";

const MAX_LOG_STRING_LEN = 1800;

function truncateText(value: string, maxLen = MAX_LOG_STRING_LEN): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen)}…`;
}

function cleanLogFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    out[k] = typeof v === "string" ? truncateText(v) : v;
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
