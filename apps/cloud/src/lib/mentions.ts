const MAX_MENTION_HANDLES = 25;
const MENTION_PATTERN = /(?:^|[\s([{"'.,:;!?])@([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})/g;

export function extractMentionHandles(text: string): ReadonlyArray<string> {
  if (!text) return [];
  const withoutCode = text.replace(/```[\s\S]*?```/g, " ").replace(/(`+)[^`\n]*?\1/g, " ");
  const seen = new Set<string>();
  const handles: string[] = [];

  for (const match of withoutCode.matchAll(MENTION_PATTERN)) {
    const raw = match[1];
    if (!raw) continue;
    const cleaned = raw.replace(/[.,:;!?]+$/g, "").toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    handles.push(cleaned);
    if (handles.length >= MAX_MENTION_HANDLES) break;
  }

  return handles;
}

export function buildMentionSnippet(text: string, maxLength = 160): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (maxLength <= 0 || normalized.length === 0) return "";
  if (normalized.length <= maxLength) return normalized;
  if (maxLength === 1) return "…";
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}
