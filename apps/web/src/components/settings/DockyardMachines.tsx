import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import { dockyardRelay } from "~/cloud/publicConfig";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Machine = { id: string; label?: string; online: boolean; linkedAt: string };

async function request<T>(query = ""): Promise<T> {
  const account = dockyardRelay()?.accountId;
  if (!account) throw new Error("D7 session unavailable");
  const response = await fetch("/api/dockyard/machines" + query, {
    method: "POST",
    headers: { "X-D7-Account": account },
    redirect: "error",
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

export function DockyardMachines() {
  const gt = useGT();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [key, setKey] = useState("");
  const [copied, setCopied] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch the current account's machine list on entry.
  useEffect(() => {
    const load = () => void request<Machine[]>().then(setMachines, () => setFailed(true));
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, []);
  async function update(id?: string) {
    if (
      id &&
      !window.confirm(
        gt`Unlink this machine and delete its history from D7? Local data will stay on the machine.`,
      )
    )
      return;
    setBusy(true);
    setFailed(false);
    try {
      if (id) {
        await unlink(id);
        return;
      }
      const result = await request<{ key: string }>("?action=create");
      setKey(result.key);
      setCopied(false);
      setMachines(await request<Machine[]>());
    } catch {
      setFailed(true);
    }
    setBusy(false);
  }
  return (
    <SettingsSection title="D7" id="d7-machines">
      <SettingsRow
        title={gt`Environments`}
        description={gt`Run node scripts/d7-link.mjs in your D7 checkout, paste the key and restart the server. Your account can control the machine and read its synced history.`}
      >
        <div className="flex gap-2">
          {key ? (
            <Button
              disabled={busy}
              onClick={() =>
                void navigator.clipboard.writeText(key).then(
                  () => setCopied(true),
                  () => setFailed(true),
                )
              }
            >
              {copied ? gt`Copied` : gt`Copy`}
            </Button>
          ) : (
            <Button disabled={busy} onClick={() => void update()}>{gt`Add`}</Button>
          )}
          <Button variant="outline" onClick={() => window.location.reload()}>
            {failed ? gt`Try again` : gt`Refresh`}
          </Button>
        </div>
      </SettingsRow>
      {machines.map((machine) => (
        <SettingsRow
          key={machine.id}
          title={machine.label ?? new Date(machine.linkedAt).toLocaleString()}
          description={!machine.label ? gt`Pending` : machine.online ? gt`Online` : gt`Offline`}
        >
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void update(machine.id)}
          >{gt`Unlink`}</Button>
        </SettingsRow>
      ))}
    </SettingsSection>
  );
}
