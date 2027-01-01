import { WORKSTREAM_WATCH_PREFIX } from "@t3tools/contracts/dockyardProtocol";

const WATCH_DELIVERY_SEQ_TAIL_RE = /^([^:]+):.*:seq:(\d+)$/;

export function parseWatchDeliverySeq(
  deliveryId: string,
): { readonly workstreamId: string; readonly maxSeq: number } | null {
  if (!deliveryId.startsWith(WORKSTREAM_WATCH_PREFIX)) return null;
  const match = WATCH_DELIVERY_SEQ_TAIL_RE.exec(deliveryId.slice(WORKSTREAM_WATCH_PREFIX.length));
  if (!match?.[1] || !match[2]) return null;
  const maxSeq = Number(match[2]);
  if (!Number.isFinite(maxSeq) || maxSeq <= 0) return null;
  return { workstreamId: match[1], maxSeq };
}
