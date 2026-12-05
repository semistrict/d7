import { T, useGT } from "gt-react";
import { AlertTriangleIcon, CloudUploadIcon, CpuIcon, DownloadIcon } from "lucide-react";
import { useEffect, useState } from "react";
import {
  attachBrowserUnkernelToThread,
  useBrowserUnkernelState,
} from "~/lib/browserUnkernelManager";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

const SLOW_OPERATION_NOTICE_DELAY_MS = 2_000;

/**
 * Surfaces explicit, live composer notices whenever a Dockyard browser VM operation
 * is expected to take more than ~2–3 seconds (or fails), so the user always knows
 * exactly what is happening and why.
 */
export function useDockyardSandboxBanner(threadId: string | null): ComposerBannerStackItem | null {
  const gt = useGT();
  const browserVm = useBrowserUnkernelState(threadId ?? "");

  const isBooting = browserVm.phase === "connecting" || browserVm.phase === "booting";
  const isSyncingDisk = browserVm.phase === "ready" && browserVm.sync?.state === "syncing";
  const isError = browserVm.phase === "error" || browserVm.phase === "unsupported";
  const isLongRunningActivity = Boolean(threadId) && (isBooting || isSyncingDisk);

  const [nowMs, setNowMs] = useState(() => Date.now());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 1 Hz elapsed-second ticker active only while a browser VM boot or cladefs cloud sync is running
  useEffect(() => {
    if (!isLongRunningActivity) return;
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => {
      window.clearInterval(interval);
    };
  }, [isLongRunningActivity]);

  if (!threadId || browserVm.phase === "idle") {
    return null;
  }

  if (isError) {
    const isUnsupported = browserVm.phase === "unsupported";
    return {
      id: `dockyard-browser-vm:error:${threadId}`,
      group: "environment",
      variant: isUnsupported ? "warning" : "error",
      icon: <AlertTriangleIcon />,
      title: isUnsupported
        ? gt`Browser VM is unsupported in this browser`
        : gt`Browser VM failed to start`,
      description:
        browserVm.detail || gt`Check browser WebAssembly JSPI and cross-origin isolation support.`,
      actions: (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => attachBrowserUnkernelToThread(threadId, { forceRestart: true })}
        >
          <T>Retry</T>
        </Button>
      ),
    };
  }

  if (isSyncingDisk && browserVm.syncStartedAt !== null) {
    const syncElapsedMs = Math.max(0, nowMs - browserVm.syncStartedAt);
    if (syncElapsedMs < SLOW_OPERATION_NOTICE_DELAY_MS) {
      return null;
    }
    const elapsedSec = Math.max(1, Math.floor(syncElapsedMs / 1_000));
    const dirtyCount = browserVm.sync?.dirtyCount ?? 0;
    return {
      id: `dockyard-browser-vm:sync:${threadId}`,
      group: "environment",
      variant: "info",
      icon: <CloudUploadIcon />,
      title:
        dirtyCount > 0
          ? gt`Saving browser VM disk to cloud (${{ count: dirtyCount }} extents · ${{ seconds: elapsedSec }}s)`
          : gt`Saving browser VM disk to cloud (${{ seconds: elapsedSec }}s)`,
      description: gt`Your VM is ready to use. Uploading workspace changes to cloud storage in the background.`,
    };
  }

  if (!isBooting) {
    return null;
  }

  const stageElapsedMs = Math.max(
    0,
    nowMs - (browserVm.stageStartedAt ?? browserVm.bootStartedAt ?? nowMs),
  );
  const totalElapsedMs = Math.max(0, nowMs - (browserVm.bootStartedAt ?? nowMs));
  const stageElapsedSec = Math.max(1, Math.floor(stageElapsedMs / 1_000));
  const totalElapsedSec = Math.max(1, Math.floor(totalElapsedMs / 1_000));

  // Show immediately for stages known to take >2–3s; wait 2s for quick connect/config steps.
  const isKnownSlowStage =
    browserVm.stage === "cloning-repo" ||
    (browserVm.stage === "restoring-snapshot" && browserVm.snapshotDownloading) ||
    (browserVm.bootMode === "cold-boot" &&
      (browserVm.stage === "booting-linux" ||
        browserVm.stage === "starting-init" ||
        browserVm.stage === "starting-server"));

  if (!isKnownSlowStage && totalElapsedMs < SLOW_OPERATION_NOTICE_DELAY_MS) {
    return null;
  }

  if (browserVm.stage === "restoring-snapshot") {
    const pct = browserVm.progressPct;
    if (browserVm.snapshotDownloading) {
      return {
        id: `dockyard-browser-vm:boot:${threadId}`,
        group: "environment",
        variant: "info",
        icon: <DownloadIcon />,
        title:
          pct !== null
            ? gt`Downloading browser VM snapshot (${{ pct }}% · ${{ seconds: totalElapsedSec }}s)`
            : gt`Downloading browser VM snapshot (${{ seconds: totalElapsedSec }}s)`,
        description:
          browserVm.detail ||
          gt`One-time ~100 MB download cached in your browser so future threads start in a few seconds.`,
      };
    }
    return {
      id: `dockyard-browser-vm:boot:${threadId}`,
      group: "environment",
      variant: "info",
      icon: <Spinner className="size-3.5" />,
      title:
        pct !== null
          ? gt`Restoring cached browser VM snapshot (${{ pct }}% · ${{ seconds: totalElapsedSec }}s)`
          : gt`Restoring cached browser VM snapshot (${{ seconds: totalElapsedSec }}s)`,
      description:
        browserVm.detail || gt`Loading pre-warmed Linux + t3-server directly from browser storage.`,
    };
  }

  if (browserVm.stage === "cloning-repo") {
    const repo = browserVm.repoFullName;
    return {
      id: `dockyard-browser-vm:boot:${threadId}`,
      group: "environment",
      variant: "info",
      icon: <DownloadIcon />,
      title: repo
        ? gt`Unpacking ${{ repo }} into browser VM (${{ seconds: stageElapsedSec }}s)`
        : gt`Unpacking repository into browser VM (${{ seconds: stageElapsedSec }}s)`,
      description:
        browserVm.detail ||
        gt`Downloading and extracting the repository archive into your browser VM's ext4 disk.`,
    };
  }

  if (browserVm.stage === "starting-server") {
    const isCold = browserVm.bootMode === "cold-boot";
    const coldReasonDesc =
      browserVm.coldBootReason === "existing-disk"
        ? gt`Reloading this thread's saved disk: starting t3-server from scratch (~30–40s).`
        : browserVm.coldBootReason === "low-memory"
          ? gt`Device memory is below the 1 GB warm snapshot requirement: starting t3-server from scratch (~30–40s).`
          : browserVm.coldBootReason === "restore-failed"
            ? gt`Warm snapshot restore failed: falling back to cold-booting t3-server (~30–40s).`
            : gt`Starting headless t3-server inside the browser Linux VM (~30–40s on cold boot).`;
    return {
      id: `dockyard-browser-vm:boot:${threadId}`,
      group: "environment",
      variant: "info",
      icon: <Spinner className="size-3.5" />,
      title: isCold
        ? gt`Cold-booting t3-server in browser VM (${{ seconds: stageElapsedSec }}s)`
        : gt`Connecting to browser VM t3-server (${{ seconds: stageElapsedSec }}s)`,
      description: isCold
        ? coldReasonDesc
        : gt`Syncing provider credentials and settings into the restored t3-server.`,
    };
  }

  if (
    browserVm.stage === "booting-linux" ||
    browserVm.stage === "starting-init" ||
    browserVm.stage === "init-disk"
  ) {
    return {
      id: `dockyard-browser-vm:boot:${threadId}`,
      group: "environment",
      variant: "info",
      icon: <CpuIcon />,
      title: gt`Cold-booting Linux in browser VM (${{ seconds: totalElapsedSec }}s)`,
      description:
        browserVm.coldBootReason === "existing-disk"
          ? gt`Mounting this thread's saved cladefs disk and booting Linux before starting t3-server.`
          : browserVm.detail || gt`Initializing ext4 disk and booting arm64 Linux in WebAssembly.`,
    };
  }

  return {
    id: `dockyard-browser-vm:boot:${threadId}`,
    group: "environment",
    variant: "info",
    icon: <Spinner className="size-3.5" />,
    title: gt`Preparing browser VM (${{ seconds: totalElapsedSec }}s)`,
    description: browserVm.detail || gt`Loading WebAssembly kernel and opening cladefs disks.`,
  };
}
