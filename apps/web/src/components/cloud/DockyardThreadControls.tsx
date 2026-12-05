import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, CpuIcon, GitForkIcon, GlobeIcon, LockIcon, Share2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import {
  attachBrowserUnkernelToThread,
  flushBrowserUnkernelNow,
  scheduleDetachBrowserUnkernel,
  useBrowserUnkernelState,
} from "~/lib/browserUnkernelManager";
import {
  forkDockyardThread,
  getDockyardThreadSharing,
  hasDockyardOrgPermission,
  updateDockyardThreadSharing,
  type DockyardThreadSharing,
} from "~/lib/dockyardApi";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useDockyardContext } from "./DockyardOrgSwitcher";

export function DockyardThreadControls({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const context = useDockyardContext();
  const gt = useGT();
  const navigate = useNavigate();
  const [sharing, setSharing] = useState<DockyardThreadSharing | null>(null);
  const [busy, setBusy] = useState(false);
  const browserVm = useBrowserUnkernelState(threadId);
  const isOwner = Boolean(context && sharing && sharing.ownerUserId === context.user.userId);
  const wantsBrowserUnkernel = Boolean(
    context && isOwner && context.sandbox?.backend === "browser-unkernel",
  );

  const activeOrgId = context?.activeOrg.orgId ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Dockyard thread sharing metadata from the cloud API when the active thread changes
  useEffect(() => {
    if (!activeOrgId) return;
    let cancelled = false;
    void getDockyardThreadSharing(threadId).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        setSharing(result.data);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeOrgId, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes browser-side unkernel Web Worker lifecycle with the active Dockyard thread
  useEffect(() => {
    if (!wantsBrowserUnkernel) return;
    attachBrowserUnkernelToThread(threadId);
    return () => {
      scheduleDetachBrowserUnkernel(threadId);
    };
  }, [threadId, wantsBrowserUnkernel]);

  if (!context || !sharing) return null;

  const canShareThread = hasDockyardOrgPermission(context.activeOrg, "threads:share");
  const ownerLabel = sharing.ownerGithubLogin
    ? `@${sharing.ownerGithubLogin}`
    : sharing.ownerUserId.slice(0, 14);

  const handleSetVisibility = async (visibility: "private" | "org") => {
    if (busy || sharing.visibility === visibility) return;
    setBusy(true);
    const result = await updateDockyardThreadSharing(threadId, visibility);
    setBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update thread sharing`,
        description: result.error,
      });
      return;
    }
    setSharing(result.data);
    toastManager.add({
      type: "success",
      title:
        visibility === "org"
          ? gt`Thread shared read-only with ${{ org: context.activeOrg.name }}`
          : gt`Thread is now private`,
    });
  };

  const handleFork = async () => {
    if (busy) return;
    setBusy(true);
    const progressToast = toastManager.add({
      type: "loading",
      title: gt`Forking thread...`,
      description: gt`Creating an isolated copy of this thread`,
      timeout: 0,
    });
    const result = await forkDockyardThread(threadId);
    toastManager.close(progressToast);
    setBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not fork thread`,
        description: result.error,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Forked thread into your workspace`,
    });
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: result.data.threadId as ThreadId },
    });
  };

  if (!isOwner) {
    return (
      <div className="flex shrink-0 items-center gap-1.5" data-dockyard-thread-readonly="true">
        <Badge variant="secondary" size="sm">
          <T>
            Read-only · <Var>{ownerLabel}</Var>
          </T>
        </Badge>
        <Button size="xs" variant="default" disabled={busy} onClick={() => void handleFork()}>
          {busy ? <Spinner className="size-3" /> : <GitForkIcon />}
          {busy ? <T>Forking...</T> : <T>Fork</T>}
        </Button>
      </div>
    );
  }

  const browserVmBadge =
    wantsBrowserUnkernel && browserVm.phase !== "idle" ? (
      <Button
        size="xs"
        variant={
          browserVm.phase === "error" || browserVm.phase === "unsupported"
            ? "destructive"
            : "outline"
        }
        title={browserVm.detail || gt`Browser unkernel + cladefs`}
        onClick={() => {
          if (browserVm.phase === "ready") {
            flushBrowserUnkernelNow();
          } else if (browserVm.phase === "error" || browserVm.phase === "unsupported") {
            attachBrowserUnkernelToThread(threadId, { forceRestart: true });
          }
        }}
        data-dockyard-browser-unkernel={browserVm.phase}
      >
        {browserVm.phase === "booting" ||
        browserVm.phase === "connecting" ||
        browserVm.sync?.state === "syncing" ? (
          <Spinner className="size-3" />
        ) : (
          <CpuIcon />
        )}
        {browserVm.phase === "ready"
          ? browserVm.sync?.state === "syncing"
            ? gt`Syncing cladefs…`
            : gt`Browser VM · v${{ version: browserVm.sync?.version ?? 0 }}`
          : browserVm.phase === "booting" || browserVm.phase === "connecting"
            ? browserVm.stage === "cloning-repo"
              ? gt`Syncing repo…`
              : gt`Booting VM…`
            : browserVm.phase === "unsupported"
              ? gt`VM unsupported`
              : browserVm.phase === "error"
                ? gt`VM error`
                : gt`Browser VM`}
      </Button>
    ) : null;

  if (!canShareThread) {
    return browserVmBadge ? (
      <div className="flex shrink-0 items-center gap-1.5">{browserVmBadge}</div>
    ) : null;
  }

  return (
    <div className="flex shrink-0 items-center gap-1.5" data-dockyard-thread-share="true">
      {browserVmBadge}
      <Menu>
        <MenuTrigger
          render={
            <Button size="xs" variant="outline" disabled={busy} aria-label={gt`Share thread`} />
          }
        >
          {busy ? <Spinner /> : sharing.visibility === "org" ? <GlobeIcon /> : <Share2Icon />}
          {sharing.visibility === "org" ? gt`Shared` : gt`Share`}
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={() => void handleSetVisibility("private")}>
            <LockIcon />
            <span className="flex-1">
              <T>Private</T>
            </span>
            {sharing.visibility === "private" ? <CheckIcon /> : null}
          </MenuItem>
          <MenuItem onClick={() => void handleSetVisibility("org")}>
            <GlobeIcon />
            <span className="flex-1">
              <T>Share with org (read-only)</T>
            </span>
            {sharing.visibility === "org" ? <CheckIcon /> : null}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </div>
  );
}
