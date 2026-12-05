import { describe, expect, it } from "vite-plus/test";
import {
  extractOtlpSpans,
  extractThreadIdFromPathname,
  shouldLogRpcSuccess,
  summarizeRpcForLog,
} from "./observability.ts";

describe("Dockyard 7 observability helpers", () => {
  it("summarizes RPC payloads without leaking prompt text or secrets", () => {
    const summary = summarizeRpcForLog("orchestration.dispatchCommand", {
      type: "thread.turn.start",
      threadId: "5ae9ee9b-6784-4a8f-97a1-6e676764bc6e",
      projectId: "prj_123",
      message: { text: "super secret user prompt" },
      token: "ghp_secret",
      modelSelection: { provider: "antigravity", model: "gemini-4-neon" },
    });
    expect(summary.commandType).toBe("thread.turn.start");
    expect(summary.threadId).toBe("5ae9ee9b-6784-4a8f-97a1-6e676764bc6e");
    expect(summary.projectId).toBe("prj_123");
    expect(summary.detail).toEqual({
      modelProvider: "antigravity",
      model: "gemini-4-neon",
    });
    expect(JSON.stringify(summary)).not.toContain("super secret user prompt");
    expect(JSON.stringify(summary)).not.toContain("ghp_secret");
  });

  it("filters heartbeat and high-frequency terminal RPCs while logging user-meaningful actions", () => {
    expect(shouldLogRpcSuccess("server.probe", null)).toBe(false);
    expect(shouldLogRpcSuccess("server.subscribeResourceTelemetry", null)).toBe(false);
    expect(shouldLogRpcSuccess("terminal.write", null)).toBe(false);
    expect(shouldLogRpcSuccess("terminal.resize", null)).toBe(false);
    expect(shouldLogRpcSuccess("terminal.open", null)).toBe(true);
    expect(shouldLogRpcSuccess("terminal.attach", null)).toBe(true);
    expect(shouldLogRpcSuccess("orchestration.subscribeThread", null)).toBe(true);
    expect(shouldLogRpcSuccess("orchestration.dispatchCommand", "thread.turn.start")).toBe(true);
    expect(shouldLogRpcSuccess("vcs.refreshBranch", null)).toBe(true);
  });

  it("extracts decoded thread IDs from HTTP pathnames", () => {
    expect(
      extractThreadIdFromPathname(
        "/api/orchestration/threads/thread%3Asubagent%3A7ad7b2f34bafa1e2/bounded",
      ),
    ).toBe("thread:subagent:7ad7b2f34bafa1e2");
    expect(
      extractThreadIdFromPathname(
        "/api/dockyard/threads/5ae9ee9b-6784-4a8f-97a1-6e676764bc6e/sharing",
      ),
    ).toBe("5ae9ee9b-6784-4a8f-97a1-6e676764bc6e");
    expect(extractThreadIdFromPathname("/api/auth/session")).toBeNull();
  });

  it("extracts error and slow spans from OTLP JSON while redacting sensitive attributes", () => {
    const otlp = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  name: "fast.ok.span",
                  traceId: "t1",
                  spanId: "s1",
                  startTimeUnixNano: "1000000000",
                  endTimeUnixNano: "1050000000",
                  status: { code: 1 },
                  attributes: [],
                },
                {
                  name: "rpc.subscribeThread",
                  traceId: "t2",
                  spanId: "s2",
                  startTimeUnixNano: "1000000000",
                  endTimeUnixNano: "1300000000",
                  status: { code: 2, message: "StartSession failed (already_exists)" },
                  attributes: [
                    { key: "t3code.thread_id", value: { stringValue: "5ae9ee9b" } },
                    { key: "authorization", value: { stringValue: "Bearer secret" } },
                    { key: "error.type", value: { stringValue: "RpcError" } },
                  ],
                  events: [
                    {
                      name: "exception",
                      attributes: [
                        {
                          key: "exception.message",
                          value: { stringValue: "session works on project dockyard7, not d7" },
                        },
                      ],
                    },
                  ],
                },
                {
                  name: "ui.thread.open",
                  traceId: "t3",
                  spanId: "s3",
                  startTimeUnixNano: "1000000000",
                  endTimeUnixNano: "4500000000",
                  status: { code: 1 },
                  attributes: [{ key: "t3code.thread_id", value: { stringValue: "abc" } }],
                },
              ],
            },
          ],
        },
      ],
    };

    const extracted = extractOtlpSpans(otlp);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]).toMatchObject({
      name: "rpc.subscribeThread",
      isError: true,
      durationMs: 300,
      statusMessage: "StartSession failed (already_exists)",
      exceptionMessage: "session works on project dockyard7, not d7",
      attributes: {
        "t3code.thread_id": "5ae9ee9b",
        "error.type": "RpcError",
      },
    });
    expect(extracted[0]?.attributes).not.toHaveProperty("authorization");
    expect(extracted[1]).toMatchObject({
      name: "ui.thread.open",
      isError: false,
      isSlow: true,
      durationMs: 3500,
    });
  });
});
