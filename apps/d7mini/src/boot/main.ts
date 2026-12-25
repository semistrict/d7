/** Boots Linux and the Dockyard 7 server inside the page, then starts the web client on top. */
import type { RekernelBridge } from "@t3tools/contracts/rekernel";
import type { WorkerKernel } from "unkernel/web";
import { createKernel, opfsAvailable, serveJsPrograms, serveWasiPrograms } from "unkernel/web";

import { KERNEL_URL, prepareDisks } from "./disks.ts";
import { findPairingToken, GuestServer } from "./guestServer.ts";
import { HostFolders } from "./hostFolders.ts";
import { showProgress } from "./progress.ts";
import { claimDisk } from "./tabOwnership.ts";
import { Tailscale } from "./tailscale.ts";

declare global {
  interface Window {
    /** `vm` is for debugging and end-to-end tests; the web client only sees `RekernelBridge`. */
    __rekernel?: RekernelBridge & { readonly vm: WorkerKernel };
    __T3_BROWSER_BOOTED__?:
      | { readonly ok: true; readonly bootMs: number; readonly serverReadyMs: number }
      | { readonly ok: false; readonly error: string };
  }
}

const FLUSH_TIMEOUT_MS = 3_000;
const MAX_CPUS = 4;

/** The build points this at the web client's own entry; see `vite.config.ts`. */
const appEntry = () =>
  document.querySelector<HTMLMetaElement>('meta[name="rekernel-app-entry"]')?.content;

async function requireBrowserSupport(): Promise<void> {
  if (!window.crossOriginIsolated) {
    throw new Error("This page was served without the headers Linux needs. Reload to try again.");
  }
  try {
    // TypeScript does not know 64-bit memories yet.
    const memory64 = { initial: 1n, maximum: 2n, shared: true, address: "i64" };
    void new WebAssembly.Memory(memory64 as unknown as WebAssembly.MemoryDescriptor);
  } catch {
    throw new Error("This browser cannot run 64-bit WebAssembly. Use Chrome 133 or newer.");
  }
  if (!(await opfsAvailable())) {
    throw new Error("This browser window cannot store files. Private windows are not supported.");
  }
}

let linux: WorkerKernel | null = null;

/** Reloading is like pulling the plug on Linux, so its disk is written out first. */
async function restart(): Promise<void> {
  await linux?.sync({ timeout: FLUSH_TIMEOUT_MS }).catch(() => false);
  await linux?.stop({ code: 0, reason: "restart" }).catch(() => {});
  location.reload();
}

async function bootLinux(tailscale: Tailscale): Promise<WorkerKernel> {
  const disks = await prepareDisks();
  showProgress("Starting Linux", "", 55);
  const node = await tailscale.load();
  const relay = new URL("/wisp/", location.origin);
  relay.protocol = relay.protocol === "https:" ? "wss:" : "ws:";
  const kernel = await createKernel({
    kernel: KERNEL_URL,
    worker: true,
    cpus: Math.min(MAX_CPUS, navigator.hardwareConcurrency || 2),
    disks,
    net: {
      kind: "net",
      backend: tailscale.tailscaleOnly ? { kind: "none" } : { kind: "wisp", servers: relay.href },
      ...(node ? { tailscale: node } : {}),
    },
    onTailscale: tailscale.onEvent,
    log: (message) => console.warn("[linux]", message),
  });
  linux = kernel;
  // Linux boots without a disk it could not open, and would then start out empty.
  const [skipped] = kernel.skippedDisks;
  if (skipped) {
    await kernel.stop({ code: 1, reason: "missing disk" });
    throw new Error(`Linux could not open its disk: ${skipped.reason}. Reload to try again.`);
  }
  return kernel;
}

/**
 * The guest's init forbids linking the server to Dockyard 7. The server reads its policy when it
 * starts, which it does only once the page serves programs, so this must come before that.
 */
async function allowDockyardLink(kernel: WorkerKernel): Promise<void> {
  const policy = { schemaVersion: 1, organization: "rekernel", limits: { telemetry: false } };
  const { exitCode, stderr } = await kernel.exec("/bin/sh", [
    "-c",
    `echo '${JSON.stringify(policy)}' > /etc/t3code/policy.json`,
  ]);
  if (exitCode !== 0) throw new Error(`Could not set up the Dockyard 7 server: ${stderr}`);
}

function watchPairingToken(kernel: WorkerKernel): Promise<string> {
  return new Promise((resolve) => {
    let output = "";
    const decoder = new TextDecoder();
    const stop = kernel.onOutput((bytes) => {
      output += decoder.decode(bytes, { stream: true });
      const token = findPairingToken(output);
      if (token === null) return;
      stop();
      resolve(token);
    });
  });
}

async function boot(): Promise<void> {
  await requireBrowserSupport();
  await claimDisk(() => void restart());
  window.addEventListener("pagehide", () => void linux?.stop({ code: 0, reason: "pagehide" }));

  showProgress("Checking storage", "", 10);
  const tailscale = new Tailscale(restart);
  const bootStart = performance.now();
  const kernel = await bootLinux(tailscale);
  const bootMs = Math.round(performance.now() - bootStart);

  const pairingToken = watchPairingToken(kernel);
  await Promise.all([tailscale.attach(kernel), allowDockyardLink(kernel)]);
  if (!kernel.vsock) throw new Error("Linux started without its connection to the page.");
  serveJsPrograms(kernel.vsock);
  serveWasiPrograms(kernel.vsock);

  const folders = new HostFolders(kernel);
  const foldersRestored = folders
    .restore()
    .catch((error: unknown) => console.error("Could not restore mounted folders", error));
  window.__rekernel = { vm: kernel, ...folders.bridge, tailscale: tailscale.bridge };

  showProgress("Starting the Dockyard 7 server", "", 75);
  const serverStart = performance.now();
  const server = new GuestServer(kernel);
  await server.waitUntilReady();
  const serverReadyMs = Math.round(performance.now() - serverStart);
  await server.signIn(await pairingToken);
  server.install();

  showProgress("Opening Dockyard 7", "", 95);
  await foldersRestored;
  const entry = appEntry();
  if (!entry) throw new Error("This page was built without the web client.");
  await import(/* @vite-ignore */ entry);
  window.__T3_BROWSER_BOOTED__ = { ok: true, bootMs, serverReadyMs };
}

boot().catch((error: unknown) => {
  console.error("Boot failed", error);
  const message = error instanceof Error ? error.message : String(error);
  showProgress("Dockyard 7 could not start", message);
  window.__T3_BROWSER_BOOTED__ = { ok: false, error: message };
});
