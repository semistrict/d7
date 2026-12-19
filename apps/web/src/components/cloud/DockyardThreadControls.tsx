import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { GitForkIcon } from "lucide-react";
import { useState } from "react";
import { forkDockyardThread } from "~/lib/dockyardApi";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useDockyardContext } from "./DockyardOrgSwitcher";
import { DockyardThreadHeaderWorkstreamExtras } from "./workstreams/DockyardThreadPresence";

export function DockyardThreadControls({
  environmentId,
  threadId,
  projectId = null,
  branch = null,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId?: string | null | undefined;
  readonly branch?: string | null | undefined;
}) {
  const context = useDockyardContext();
  const gt = useGT();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  if (!context) return null;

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

  return (
    <div className="flex shrink-0 items-center gap-1.5" data-dockyard-thread-controls="true">
      <DockyardThreadHeaderWorkstreamExtras
        environmentId={environmentId}
        threadId={threadId}
        projectId={projectId}
        branch={branch}
      />
      <Button
        size="xs"
        variant="outline"
        disabled={busy}
        aria-label={gt`Fork thread`}
        onClick={() => void handleFork()}
      >
        {busy ? <Spinner size="xs" /> : <GitForkIcon />}
        {busy ? <T>Forking…</T> : <T>Fork</T>}
      </Button>
    </div>
  );
}
