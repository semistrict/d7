import { HOST_RUNNER_WS_PATH } from "@t3tools/contracts/hostRunner";

import { loadUndici } from "../outboundHttp.ts";
import type { HostRunner } from "./HostRunner.ts";

export interface TunnelWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
}

export interface HostRunnerTunnelOptions {
  readonly cloudOrigin: string;
  readonly hostId: string;
  readonly token: string;
  readonly runner: HostRunner;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly createWebSocket?: (
    url: string,
    options: { readonly headers: Record<string, string> },
  ) => TunnelWebSocketLike;
}

const WS_READY_STATE_OPEN = 1;

/**
 * Maintains the outbound WebSocket connection from a local `HostRunner` to `HostDO`
 * (`/_d7/host/:hostId/ws`), automatically reconnecting with bounded exponential backoff so
 * supervised harnesses survive Cloudflare deploys and transient network drops.
 */
export function startHostRunnerTunnel(options: HostRunnerTunnelOptions): {
  readonly stop: () => Promise<void>;
} {
  const createWebSocket =
    options.createWebSocket ??
    ((url: string, init: { readonly headers: Record<string, string> }) => {
      const { WebSocket } = loadUndici();
      return new WebSocket(url, init) as unknown as TunnelWebSocketLike;
    });
  const wsUrl = new URL(
    `${HOST_RUNNER_WS_PATH}/${encodeURIComponent(options.hostId)}/ws`,
    options.cloudOrigin,
  );
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";

  const initialBackoffMs = options.initialBackoffMs ?? 250;
  const maxBackoffMs = options.maxBackoffMs ?? 10_000;
  let stopped = false;
  let backoffMs = initialBackoffMs;
  let activeSocket: TunnelWebSocketLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleReconnect = () => {
    if (stopped) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
    // oxlint-disable-next-line effecttsgo/global-timers -- Standalone reconnect loop outside Effect runtime.
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (stopped) return;
    const ws = createWebSocket(wsUrl.toString(), {
      headers: { Authorization: `D7-Host ${options.token}` },
    });
    activeSocket = ws;

    ws.addEventListener("open", () => {
      if (stopped || activeSocket !== ws) {
        ws.close();
        return;
      }
      backoffMs = initialBackoffMs;
      options.runner.attachTransport({
        send(encodedFrame) {
          if (ws.readyState === WS_READY_STATE_OPEN) {
            ws.send(encodedFrame);
          }
        },
      });
    });

    ws.addEventListener("message", (event) => {
      const data = typeof event.data === "string" ? event.data : String(event.data);
      void options.runner.handleRawCloudFrame(data);
    });

    const handleDisconnect = () => {
      if (activeSocket !== ws) return;
      activeSocket = null;
      options.runner.detachTransport("Cloud WebSocket closed");
      scheduleReconnect();
    };

    ws.addEventListener("close", handleDisconnect);
    ws.addEventListener("error", handleDisconnect);
  };

  connect();

  return {
    async stop() {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const ws = activeSocket;
      activeSocket = null;
      options.runner.detachTransport("Host Runner tunnel stopped");
      if (ws) {
        try {
          ws.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }
    },
  };
}
