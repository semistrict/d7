// oxlint-disable effecttsgo/node-builtin-import -- Runs real programs in place of the guest's.
import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import { describe, expect, it, vi } from "vite-plus/test";

import type { GuestProgram, WorkerLinuxVmInstance } from "virtual:d7-cloud-vm-guest";

import {
  cladefsCellPrefix,
  deriveCladefsHolderId,
  encodeCrockfordBase32Padded,
  generateRandomCladefsCellId,
} from "./cell-id.ts";
import { dataDiskTemplate } from "./data-disk-template.ts";
import { authorizeGitHub } from "./git-auth.ts";
import { OutgoingTcp } from "./outgoing-tcp.ts";
import { createPiCommand } from "./pi-command.ts";
import { runCommand } from "./run-command.ts";

const CROCKFORD_RE = /^[0-9a-hjkmnp-tv-z]{13}$/;

describe("CladeFS cell identity", () => {
  it("formats u64 values in padded Crockford base32 matching cladefs base32_id", () => {
    expect(encodeCrockfordBase32Padded(0n)).toBe("0000000000000");
    expect(encodeCrockfordBase32Padded(1n)).toBe("0000000000001");
    expect(encodeCrockfordBase32Padded(0xffff_ffff_ffff_ffffn)).toBe("fzzzzzzzzzzzz");
  });

  it("generates fresh unique TENANT/CELL ids, R2 prefixes, and decimal u64 holders", async () => {
    const a = generateRandomCladefsCellId();
    const b = generateRandomCladefsCellId();
    expect(a).not.toBe(b);
    const [tenant, cell] = a.split("/");
    expect(tenant).toBe("0000000000001");
    expect(cell).toMatch(CROCKFORD_RE);
    expect(cell).not.toBe("0000000000000");
    expect(cladefsCellPrefix(a)).toBe(`tenants/${tenant}/cells/${cell}/`);

    const holder = await deriveCladefsHolderId("do-id-alpha");
    expect(holder).toMatch(/^[1-9][0-9]*$/);
    expect(BigInt(holder)).toBeLessThanOrEqual(0xffff_ffff_ffff_ffffn);
  });
});

describe("dataDiskTemplate", () => {
  it("keeps what a disk was made from, for its blocks are still read from there", () => {
    expect(dataDiskTemplate(null, true)).toBe("128MiB");
    expect(dataDiskTemplate(null, false)).toBe("32GiB");
    expect(dataDiskTemplate("128MiB", true)).toBe("128MiB");
    expect(dataDiskTemplate("32GiB", true)).toBe("32GiB");
    expect(() => dataDiskTemplate("64GiB", true)).toThrow(/Unknown disk template/);
  });
});

describe("authorizeGitHub", () => {
  it("gives the token to github.com only, for repositories it may be used for", async () => {
    const asked: string[] = [];
    const lookups = [
      async () => null,
      async (repository: string) => {
        asked.push(repository);
        return repository === "acme/app" ? "gho_token" : null;
      },
    ];
    const headersFor = (url: string) => authorizeGitHub(new URL(url), lookups);

    expect(await headersFor("https://github.com/acme/app.git")).toEqual({
      Authorization: `Basic ${btoa("x-access-token:gho_token")}`,
    });
    expect(await headersFor("https://github.com/acme/other")).toBeUndefined();
    for (const url of [
      "http://github.com/acme/app.git",
      "https://github.com:8443/acme/app.git",
      "https://github.com.evil.example/acme/app.git",
      "https://github.com/acme/app.git/extra",
    ]) {
      expect(await headersFor(url)).toBeUndefined();
    }
    expect(asked).toEqual(["acme/app", "acme/other"]);
  });
});

describe("Linux Pi processes", () => {
  it("cancels guest commands when the Pi process goes away and releases the machine for the next run", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const ended = Promise.withResolvers<{ type: "signal"; signal: number }>();
    const events: string[] = [];
    const command = createPiCommand(
      {
        async run(io) {
          if (io.pid === 43) return 0;
          const child = io.bash(1, "sleep 60", io.write);
          await io.closed();
          expect(await child).toBe(137);
          return 130;
        },
      },
      () => ({
        spawn: async (_file, _args, { signal }) => ({
          pid: 44,
          stdin: new WritableStream({ close: () => started.resolve(signal) }),
          stdout: new ReadableStream({ start: (stream) => stream.close() }),
          stderr: new ReadableStream({ start: (stream) => stream.close() }),
          ended: ended.promise,
          kill(name) {
            events.push(name);
            ended.resolve({ type: "signal", signal: 9 });
          },
          async close() {
            events.push("close");
          },
        }),
      }),
    );
    const context = (pid: number, signal: AbortSignal) => ({
      args: ["--mode", "rpc"],
      pid,
      cwd: "/home/agent/workspace",
      stdin: new ReadableStream<Uint8Array>(),
      stdout: new WritableStream<Uint8Array | string>(),
      stderr: new WritableStream<Uint8Array | string>(),
      signal,
    });
    const process = new AbortController();
    const first = command(context(42, process.signal));
    const childSignal = await started.promise;
    expect(childSignal.aborted).toBe(false);
    process.abort();
    expect(childSignal.aborted).toBe(true);
    expect(await command(context(43, new AbortController().signal))).toBe(0);
    expect(await first).toBe(130);
    expect(events).toEqual(["SIGKILL", "close"]);
  });
});

describe("runCommand", () => {
  /** This computer's processes, started like the guest starts them: each leads a process group. */
  const started: number[] = [];
  const vm = {
    exec: async (cmd: string, args: string[]) =>
      new Promise((resolve) => NodeChildProcess.execFile(cmd, args, () => resolve({}))),
    spawn: async (cmd: string, args: string[]) => {
      const child = NodeChildProcess.spawn(cmd, args, { detached: true });
      started.push(child.pid!);
      return {
        pid: child.pid!,
        stdin: NodeStream.Writable.toWeb(child.stdin),
        stdout: NodeStream.Readable.toWeb(child.stdout),
        stderr: NodeStream.Readable.toWeb(child.stderr),
        kill: () => {},
        close: async () => {},
        ended: new Promise((resolve) => {
          child.on("exit", (code) =>
            resolve(code === null ? { type: "signal", signal: 9 } : { type: "exit", code }),
          );
        }),
      } as unknown as GuestProgram;
    },
  } as unknown as WorkerLinuxVmInstance;
  const bash = (script: string, opts: Parameters<typeof runCommand>[3]) =>
    runCommand(vm, "/bin/bash", ["-c", script], opts);
  /** Killed children stay in the group until this computer's init has reaped them. */
  const groupIsGone = () =>
    vi.waitFor(() => expect(() => process.kill(-started.at(-1)!, 0)).toThrow("ESRCH"));

  it("gives a program its input, and returns its output and status", async () => {
    expect(await bash("cat; echo bad >&2; exit 3", { input: "in", timeout: 30_000 })).toEqual({
      stdout: "in",
      stderr: "bad\n",
      exitCode: 3,
      signal: null,
    });
  });

  it("kills a program with its children after the timeout, and keeps what it printed", async () => {
    expect(await bash("echo started; sleep 60 | cat; echo late", { timeout: 500 })).toEqual({
      stdout: "started\n",
      stderr: "Killed after 0.5 s.\n",
      exitCode: 137,
      signal: null,
    });
    await groupIsGone();
  });

  it("kills a program that prints without end", async () => {
    const result = await bash("yes", {});
    expect(result).toMatchObject({ exitCode: 137, stderr: expect.stringContaining("too much") });
    await groupIsGone();
  });

  it("kills a cancelled program with its children, and throws", async () => {
    const cancel = new AbortController();
    const run = bash("sleep 60 | cat", { signal: cancel.signal });
    setTimeout(() => cancel.abort(new Error("Cancelled")), 200);
    await expect(run).rejects.toThrow("Cancelled");
    await groupIsGone();
  });
});

describe("OutgoingTcp", () => {
  it("says why Cloudflare refused a command's connections, and nothing of other failures", async () => {
    const tcp = new OutgoingTcp(((address: { readonly hostname: string }) => ({
      opened: Promise.reject(
        new Error(
          address.hostname === "104.16.2.35"
            ? "proxy request failed, cannot connect to the specified address"
            : "connection timed out",
        ),
      ),
    })) as never);
    const command = (hostname: string) =>
      tcp.explainRefusals(async () => {
        await tcp.connect({ hostname, port: 443 }).opened.catch(() => {});
        return { stderr: "curl: (7)", exitCode: 7 };
      });

    expect(await command("192.0.2.1")).toEqual({ stderr: "curl: (7)", exitCode: 7 });
    expect(await command("104.16.2.35")).toEqual({
      stderr:
        "curl: (7)\nCloud machines cannot connect to sites behind Cloudflare. Refused while this command ran: 104.16.2.35.\n",
      exitCode: 7,
    });
  });
});
