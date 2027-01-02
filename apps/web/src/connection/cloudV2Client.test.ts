import type { HostId } from "@t3tools/contracts/hostRunner";
import { describe, expect, it } from "vite-plus/test";

import { CloudV2Client } from "./cloudV2Client.ts";

describe("CloudV2Client", () => {
  it("uses the direct 127.0.0.1 loopback fast-path for same-machine Host RPCs and Cloud HostDO for remote hosts", async () => {
    const calls: Array<{ readonly url: string; readonly auth: string | null }> = [];
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get("Authorization") });
      if (url.startsWith("http://127.0.0.1:")) {
        return Response.json({ ok: true, result: { content: "local-fast-path" } });
      }
      return Response.json({ ok: true, result: { content: "remote-cloud-tunnel" } });
    };

    const client = new CloudV2Client({
      cloudOrigin: "https://semistrict.d7.semistrict.com",
      fetchImpl,
      resolveFastPath: async () => ({
        hostId: "macbook-pro",
        loopbackUrl: "http://127.0.0.1:48123",
        loopbackToken: "loop-tok",
      }),
    });

    const local = await client.callHostRpc<{ readonly content: string }>(
      "macbook-pro" as HostId,
      "fs.read",
      { workspacePath: "/repo", relativePath: "README.md" },
    );
    expect(local).toEqual({ via: "loopback", result: { content: "local-fast-path" } });
    expect(calls[0]).toEqual({
      url: "http://127.0.0.1:48123/rpc",
      auth: "Bearer loop-tok",
    });

    const remote = await client.callHostRpc<{ readonly content: string }>(
      "ubu1-linux" as HostId,
      "fs.read",
      { workspacePath: "/repo", relativePath: "README.md" },
    );
    expect(remote).toEqual({ via: "cloud", result: { content: "remote-cloud-tunnel" } });
    expect(calls[1]?.url).toBe(
      "https://semistrict.d7.semistrict.com/api/dockyard/v2/hosts/ubu1-linux/rpc",
    );
  });

  it("queries ShellDO projects, threads, and migration status endpoints", async () => {
    const urls: Array<string> = [];
    const fetchImpl: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      urls.push(url);
      if (url.includes("/migrate/status")) {
        return Response.json({
          projects: 50,
          totalThreads: 6332,
          nativeThreads: 2,
          pendingThreads: 6000,
          migratedThreads: 330,
        });
      }
      if (url.includes("/shell/projects")) {
        return Response.json({ projects: [] });
      }
      return Response.json({ threads: [] });
    };

    const client = new CloudV2Client({
      cloudOrigin: "https://semistrict.d7.semistrict.com",
      fetchImpl,
    });

    const status = await client.getMigrationStatus();
    expect(status.totalThreads).toBe(6332);
    expect(await client.listProjects({ hostId: "macbook-pro" })).toEqual([]);
    expect(await client.listShell({ query: "thin shell", includeArchived: true })).toEqual([]);
    expect(urls).toEqual([
      "https://semistrict.d7.semistrict.com/api/dockyard/v2/migrate/status",
      "https://semistrict.d7.semistrict.com/api/dockyard/v2/shell/projects?hostId=macbook-pro",
      "https://semistrict.d7.semistrict.com/api/dockyard/v2/shell/threads?q=thin+shell&includeArchived=true",
    ]);
  });

  it("wires CloudV2Client.fromDesktopBridge directly to desktopBridge.cloudShell.getState()", async () => {
    const fetchImpl: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      return Response.json({
        ok: true,
        result: { viaUrl: url },
      });
    };

    const client = CloudV2Client.fromDesktopBridge({
      cloudOrigin: "https://semistrict.d7.semistrict.com",
      fetchImpl,
      bridge: {
        cloudShell: {
          getState: async () => ({
            enabled: true,
            cloudOrigin: "https://d7.semistrict.com",
            runner: {
              status: "running",
              hostId: "macbook-thin",
              loopbackUrl: "http://127.0.0.1:49001",
              loopbackToken: "tok-xyz",
              error: null,
            },
            legacyStateDb: {
              exists: true,
              path: "/Users/ramon/.d7/userdata/statev2.sqlite",
              sizeBytes: 16_000_000_000,
            },
          }),
          setEnabled: async () => {
            throw new Error("unused");
          },
          configureHostRunner: async () => {
            throw new Error("unused");
          },
          onStateChange: () => () => {},
        },
      },
    });

    const res = await client.callHostRpc<{ readonly viaUrl: string }>(
      "macbook-thin" as HostId,
      "git.status",
      { workspacePath: "/repo" },
    );
    expect(res).toEqual({
      via: "loopback",
      result: { viaUrl: "http://127.0.0.1:49001/rpc" },
    });
  });

  it("auto-enrolls and configures the local Host Runner on thin desktop startup with zero manual CLI", async () => {
    let configuredWith: unknown = null;
    const fetchImpl: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toBe("https://semistrict.d7.semistrict.com/api/dockyard/v2/hosts/enroll");
      return Response.json({ hostId: "host_auto_1", token: "tok_auto_1" });
    };

    const bridge = {
      cloudShell: {
        getState: async () => ({
          enabled: true,
          cloudOrigin: "https://d7.semistrict.com",
          runner: {
            status: "stopped" as const,
            hostId: null,
            loopbackUrl: null,
            loopbackToken: null,
            error: null,
          },
          legacyStateDb: {
            exists: true,
            path: "/Users/ramon/.d7/userdata/statev2.sqlite",
            sizeBytes: 16_000_000_000,
          },
        }),
        setEnabled: async () => {
          throw new Error("unused");
        },
        configureHostRunner: async (input: {
          readonly hostId: string;
          readonly token: string;
          readonly workspaces: ReadonlyArray<string>;
        }) => {
          configuredWith = input;
          return {
            enabled: true,
            cloudOrigin: "https://d7.semistrict.com",
            runner: {
              status: "running" as const,
              hostId: input.hostId,
              loopbackUrl: "http://127.0.0.1:49100",
              loopbackToken: "loop-auto",
              error: null,
            },
            legacyStateDb: {
              exists: true,
              path: "/Users/ramon/.d7/userdata/statev2.sqlite",
              sizeBytes: 16_000_000_000,
            },
          };
        },
        onStateChange: () => () => {},
      },
    };

    const client = CloudV2Client.fromDesktopBridge({
      cloudOrigin: "https://semistrict.d7.semistrict.com",
      fetchImpl,
      bridge,
    });

    const outcome = await client.ensureDesktopHostReady({ bridge });
    expect(outcome).toEqual({ status: "enrolled", hostId: "host_auto_1" });
    expect(configuredWith).toEqual({
      hostId: "host_auto_1",
      token: "tok_auto_1",
      workspaces: [],
    });
  });
});
