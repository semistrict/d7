import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import {
  AuthRelayWriteScope,
  type DockyardLinkState,
  type EnvironmentId,
} from "@t3tools/contracts";
import { dockyardRelay } from "~/cloud/publicConfig";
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
  const pending = machines.some((machine) => !machine.label);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The host registers its environment after the account approves it.
  useEffect(() => {
    if (!pending) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      if (++attempts >= 30) window.clearInterval(timer);
      void request<Machine[]>().then(
        (rows) => {
          if (
            rows.some((row) => row.label && machines.some((old) => old.id === row.id && !old.label))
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
        <SettingsRow
          title={approval.label + " · " + approval.code}
          description={gt`Only link your own machine. Check that the code matches the one in the local app. This account will be able to run threads and read synced history.`}
        >
          <div className="flex gap-2">
            <Button variant="outline" disabled={busy} onClick={finish}>{gt`Cancel`}</Button>
            <Button disabled={busy} onClick={() => void approve()}>
              {failed ? gt`Try again` : gt`Link`}
            </Button>
          </div>
        </SettingsRow>
      ) : (
        <SettingsRow
          title={gt`Environments`}
          description={
            failed
              ? gt`Could not connect. Try again.`
              : gt`On the machine you want to link, open Settings → Environments and choose Connect to D7.`
          }
        >
          <Button variant="outline" onClick={() => location.reload()}>
            {failed ? gt`Try again` : gt`Refresh`}
          </Button>
        </SettingsRow>
      )}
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

export function LocalDockyardLink({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const configure = useEnvironmentCanConfigureRelay(environmentId);
  const write = useEnvironmentScope(environmentId, AuthRelayWriteScope);
  const command = useAtomCommand(dockyardLink, { reportFailure: false });
  const [state, setState] = useState<DockyardLinkState>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const waiting = state?.status === "waiting";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- D7 approval happens in another browser tab.
  useEffect(() => {
    if (!configure || !write) return;
    let stale = false;
    const check = async () => {
      const result = await command({ target: { environmentId }, action: "status" });
      if (stale) return;
      if (result._tag === "Success") {
        setState(result.value);
        setFailed(false);
      } else setFailed(true);
    };
    void check();
    const timer = waiting ? window.setInterval(() => void check(), 2500) : undefined;
    window.addEventListener("focus", check);
    return () => {
      stale = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [environmentId, command, configure, write, waiting]);
  if (!configure || !write || state?.status === "disabled") return null;
  const start = async () => {
    setBusy(true);
    const result = await command({ target: { environmentId }, action: "start" });
    if (result._tag === "Failure") setFailed(true);
    else {
      setState(result.value);
      if (result.value.token)
        await ensureLocalApi()
          .shell.openExternal(
            "https://d7.semistrict.com/settings/connections?d7Link=" +
              encodeURIComponent(result.value.token),
          )
          .catch(() => setFailed(true));
    }
    setBusy(false);
  };
  const stop = async () => {
    const result = await command({ target: { environmentId }, action: "unlink" });
    if (result._tag === "Failure") throw new Error("D7 unavailable");
    setState(result.value);
  };
  const linked = state?.status === "linked";
  return (
    <SettingsSection title="D7" id="d7-machines">
      <SettingsRow
        title={waiting ? "D7 · " + state.code : linked ? gt`Connected` : gt`Connect to D7`}
        description={
          failed
            ? gt`Could not connect. Try again.`
            : waiting
              ? gt`Confirm this code in your browser.`
              : gt`Sync thread history and project details with your Bouncer account. Files and execution stay on this machine.`
        }
      >
        {linked ? (
          <Unlink label={gt`This machine`} onUnlink={stop} />
        ) : (
          <Button disabled={busy} onClick={() => void start()}>
            {failed ? gt`Try again` : waiting ? gt`Open in browser` : gt`Connect to D7`}
          </Button>
        )}
      </SettingsRow>
    </SettingsSection>
  );
}
