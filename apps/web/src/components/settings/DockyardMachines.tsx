import { useEffect, useRef, useState } from "react";
import { useGT } from "gt-react";
import {
  AuthRelayWriteScope,
  type DockyardLinkState,
  type EnvironmentId,
} from "@t3tools/contracts";
import { isElectron } from "~/env";
import { isLoopbackHostname } from "~/environments/primary/target";
import { usePrimaryEnvironment } from "~/state/environments";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/dialog";
import { dockyardRelay, isDockyardCloud } from "~/cloud/publicConfig";
import { dockyardLink } from "~/cloud/linkEnvironmentAtoms";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentCanConfigureRelay, useEnvironmentScope } from "~/state/session";
import { ensureLocalApi } from "~/localApi";
import { requestConfirmDialog } from "~/confirmDialog";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Machine = { id: string; label?: string; online: boolean; linkedAt: string };
type Approval = { label: string; code: string };
async function request<T>(query = "", body = ""): Promise<T> {
  const account = dockyardRelay()?.accountId;
  if (!account) throw new Error("D7 session unavailable");
  const response = await fetch("/api/dockyard/machines" + query, {
    method: "POST",
    headers: { "X-D7-Account": account },
    redirect: "error",
    body,
  });
  if (!response.ok) throw new Error(response.statusText);
  return response.json();
}
async function unlink(id: string) {
  await request("?action=unlink&id=" + encodeURIComponent(id));
  const { stopDockyardRelay } = await import("~/cloud/dockyardRelay");
  await stopDockyardRelay();
  window.location.reload();
}
function Unlink({ label, onUnlink }: { label: string; onUnlink: () => Promise<void> }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const confirm = async () => {
    if (
      !(await requestConfirmDialog(
        gt`Unlink ${{ label }} and delete its history from D7? Local data will stay on the machine.`,
        { variant: "destructive" },
      ))
    )
      return;
    setBusy(true);
    await onUnlink().catch(() => setFailed(true));
    setBusy(false);
  };
  return (
    <Button variant="outline" disabled={busy} onClick={() => void confirm()}>
      {failed ? gt`Try again` : gt`Unlink`}
    </Button>
  );
}
export function DockyardMachines() {
  const gt = useGT();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [approval, setApproval] = useState<Approval>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [token] = useState(() => new URLSearchParams(location.search).get("d7Link"));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh the directory and inspect a pending handoff from a local server.
  useEffect(() => {
    const load = () => void request<Machine[]>().then(setMachines, () => setFailed(true));
    load();
    if (token)
      void request<Approval>("?action=inspect", token).then(setApproval, () => setFailed(true));
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [token]);
  const pending = machines.some((machine) => !machine.online);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The host registers its environment after the account approves it.
  useEffect(() => {
    if (!pending) return;
    const deadline = Date.now() + 60_000;
    const timer = window.setInterval(() => {
      if (Date.now() >= deadline) {
        window.clearInterval(timer);
        return;
      }
      void request<Machine[]>().then(
        (rows) => {
          if (
            rows.some(
              (row) => row.online && machines.some((old) => old.id === row.id && !old.online),
            )
          )
            location.reload();
        },
        () => setFailed(true),
      );
    }, 2000);
    return () => window.clearInterval(timer);
  }, [pending, machines]);
  const finish = () => location.replace("/settings/connections");
  const approve = async () => {
    if (!token) return;
    setBusy(true);
    try {
      await request("?action=approve", token);
      finish();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  return (
    <SettingsSection title="D7" id="d7-machines">
      {token && approval ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) finish();
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>{gt`Sign in to D7`}</DialogTitle>
              <DialogDescription>{gt`Check the code in your local app. Signing in lets this account run threads on this machine and read its synced history.`}</DialogDescription>
              <p className="text-sm font-medium">
                {approval.label} · <span className="font-mono">{approval.code}</span>
              </p>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={finish}>{gt`Cancel`}</Button>
              <Button disabled={busy} onClick={() => void approve()}>
                {failed ? gt`Try again` : gt`Sign in`}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
      <SettingsRow
        title={gt`Environments`}
        description={
          failed
            ? gt`Could not connect. Try again.`
            : gt`Sign in with Bouncer when you open D7 on a computer. Your threads and projects sync automatically.`
        }
      >
        <Button variant="outline" onClick={finish}>
          {failed ? gt`Try again` : gt`Refresh`}
        </Button>
      </SettingsRow>
      {machines.map((machine) => {
        const label = machine.label ?? new Date(machine.linkedAt).toLocaleString();
        return (
          <SettingsRow
            key={machine.id}
            title={label}
            description={!machine.label ? gt`Pending` : machine.online ? gt`Online` : gt`Offline`}
          >
            <Unlink label={label} onUnlink={() => unlink(machine.id)} />
          </SettingsRow>
        );
      })}
    </SettingsSection>
  );
}

export function DockyardSignIn() {
  const primary = usePrimaryEnvironment();
  if (!primary || isDockyardCloud() || (!isElectron && !isLoopbackHostname(location.hostname)))
    return null;
  return (
    <LocalDockyardLink key={primary.environmentId} environmentId={primary.environmentId} startup />
  );
}

function openSignIn(token: string) {
  return ensureLocalApi().shell.openExternal(
    "https://d7.semistrict.com/settings/connections?d7Link=" + encodeURIComponent(token),
  );
}

export function LocalDockyardLink({
  environmentId,
  startup = false,
}: {
  environmentId: EnvironmentId;
  startup?: boolean;
}) {
  const gt = useGT();
  const configure = useEnvironmentCanConfigureRelay(environmentId);
  const write = useEnvironmentScope(environmentId, AuthRelayWriteScope);
  const command = useAtomCommand(dockyardLink, { reportFailure: false });
  const [state, setState] = useState<DockyardLinkState>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const opened = useRef(false);
  const status = state?.status;
  const waiting = status === "waiting";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A local server polls for the browser sign-in independently of this window.
  useEffect(() => {
    if (!configure || !write || (startup && (dismissed || (status && !waiting)))) return;
    let stale = false;
    const check = async () => {
      const result = await command({
        target: { environmentId },
        action: startup && !waiting ? "startup" : "status",
      });
      if (stale) return;
      if (result._tag === "Failure") {
        setFailed(true);
        return;
      }
      setState(result.value);
      setFailed(false);
      if (startup && isElectron && result.value.token && !opened.current) {
        opened.current = true;
        await openSignIn(result.value.token).catch(() => setFailed(true));
      }
    };
    void check();
    const timer = waiting ? window.setInterval(() => void check(), 2500) : undefined;
    window.addEventListener("focus", check);
    window.addEventListener("online", check);
    return () => {
      stale = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      window.removeEventListener("online", check);
    };
  }, [environmentId, command, configure, write, waiting, startup, dismissed, status]);
  if (!configure || !write || state?.status === "disabled") return null;
  const start = async () => {
    if (state?.token) {
      await openSignIn(state.token).catch(() => setFailed(true));
      return;
    }
    setBusy(true);
    const result = await command({ target: { environmentId }, action: "start" });
    if (result._tag === "Failure") setFailed(true);
    else {
      setState(result.value);
      if (result.value.token) await openSignIn(result.value.token).catch(() => setFailed(true));
    }
    setBusy(false);
  };
  const stop = async (action: "signOut" | "unlink") => {
    setBusy(true);
    const result = await command({ target: { environmentId }, action });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailed(true);
      return;
    }
    setFailed(false);
    setState(result.value);
  };
  const linked = state?.status === "linked";
  const description = gt`Sync thread history and project details with your Bouncer account. Files and execution stay on this machine.`;
  if (startup) {
    if (!waiting || dismissed) return null;
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) setDismissed(true);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Sign in to D7`}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
            <p className="text-sm">
              {gt`Confirm this code in your browser.`}{" "}
              <span className="font-mono font-medium">{state?.code}</span>
            </p>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDismissed(true)}>{gt`Not now`}</Button>
            <Button onClick={() => void start()}>
              {failed ? gt`Try again` : isElectron ? gt`Open in browser` : gt`Sign in with Bouncer`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    );
  }
  return (
    <SettingsSection title="D7" id="d7-machines">
      <SettingsRow
        title={waiting ? "D7 · " + state?.code : linked ? gt`Connected` : gt`Sign in to D7`}
        description={
          failed
            ? gt`Could not connect. Try again.`
            : waiting
              ? gt`Confirm this code in your browser.`
              : linked
                ? gt`Signing out stops remote access and sync. Your history stays in D7.`
                : description
        }
      >
        <div className="flex gap-2">
          {linked ? (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void stop("signOut")}
            >{gt`Sign out`}</Button>
          ) : (
            <Button disabled={busy} onClick={() => void start()}>
              {failed ? gt`Try again` : waiting ? gt`Open in browser` : gt`Sign in with Bouncer`}
            </Button>
          )}
          {linked || state?.status === "signedOut" ? (
            <Unlink label={gt`This machine`} onUnlink={() => stop("unlink")} />
          ) : null}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
