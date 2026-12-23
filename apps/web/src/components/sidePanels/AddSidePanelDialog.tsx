import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { SidePanelId } from "@t3tools/contracts/sidePanel";
import { flamingoPageUrl } from "@t3tools/shared/flamingoEmbed";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { create } from "zustand";

import { randomUUID } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

const useRequest = create<{ request: { threadRef: ScopedThreadRef; key: string } | null }>(() => ({
  request: null,
}));

export function openAddSidePanelDialog(threadRef: ScopedThreadRef) {
  useRequest.setState({ request: { threadRef, key: randomUUID() } });
}

export function AddSidePanelDialogHost() {
  const request = useRequest((state) => state.request);
  if (!request) return null;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <AddSidePanelDialog threadRef={request.threadRef} close={close} />
    </DialogWindow>
  );
}

function AddSidePanelDialog({
  threadRef,
  close,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setSidePanel = useOrchestrationCommand(threadEnvironment.setSidePanel, {
    reportFailure: false,
  });

  const submit = async () => {
    const url = flamingoPageUrl(address);
    if (url === null) {
      setError(gt`Enter the address of a Flamingo page.`);
      return;
    }
    setBusy(true);
    const panelId = SidePanelId.make(randomUUID());
    const added = await setSidePanel({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        panelId,
        panel: { name: name.trim() || gt`Flamingo page`, url },
      },
    });
    if (added._tag === "Failure") {
      const cause = squashAtomCommandFailure(added);
      setError(
        errorDisplayMessage(cause, m) ??
          thrownErrorMessage(cause, m) ??
          gt`Check the connection and try again.`,
      );
      setBusy(false);
      return;
    }
    useRightPanelStore.getState().openSidePanel(threadRef, panelId);
    close();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Add Flamingo page</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                The page opens beside this thread. Agents can use its tools, and teammates in the
                page&apos;s workspace can use it with you.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="side-panel-address">
                  <T>Address</T>
                </Label>
                <Input
                  id="side-panel-address"
                  type="url"
                  inputMode="url"
                  autoFocus
                  placeholder="https://flamingo.semistrict.com/…"
                  value={address}
                  aria-invalid={error !== null}
                  aria-describedby={error === null ? undefined : "side-panel-address-error"}
                  onChange={(event) => {
                    setAddress(event.target.value);
                    setError(null);
                  }}
                />
                {error === null ? null : (
                  <p
                    id="side-panel-address-error"
                    role="alert"
                    className="text-xs text-destructive-foreground"
                  >
                    {error}
                  </p>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="side-panel-name">
                  <T>Name</T>
                </Label>
                <Input
                  id="side-panel-name"
                  dir="auto"
                  maxLength={80}
                  placeholder={gt`Flamingo page`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy || address.trim() === ""}>
              <T>Add page</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
