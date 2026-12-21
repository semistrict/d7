import {
  SIDE_PANEL_PLUGIN_ID_PATTERN,
  type SidePanelPluginConfig,
  SidePanelPluginId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { BlocksIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { useSidePanels } from "../../state/sidePanels";
import { Badge } from "../ui/badge";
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
import { useSettingsScope } from "./SettingsScopeContext";
import { scopedSettingsTargetMember } from "./scopedSettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useScopedSettingsWriteAllowed, useUpdateScopedSettings } from "./useScopedSettings";

interface DraftPanelForm {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly command: string;
  readonly cwd: string;
  readonly port: string;
}

const EMPTY_FORM: DraftPanelForm = {
  id: "",
  name: "",
  description: "",
  command: "",
  cwd: "",
  port: "",
};

function toSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-_]+$/g, "")
    .slice(0, 64);
}

export function SidePanelsSettings() {
  const gt = useGT();
  const { scope, target } = useSettingsScope();
  const canWrite = useScopedSettingsWriteAllowed();
  const updateScopedSettings = useUpdateScopedSettings();

  const panels: ReadonlyArray<SidePanelPluginConfig> = target?.settings.sidePanels ?? [];
  const member = target ? scopedSettingsTargetMember(scope, target) : undefined;
  const { panels: discovered } = useSidePanels(target?.environmentId ?? null, member?.id ?? null);
  const repoPanels = discovered.filter((entry) => entry.source === "repo");

  const [editingIndex, setEditingIndex] = useState<number | "new" | null>(null);
  const [form, setForm] = useState<DraftPanelForm>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);

  const openNew = () => {
    setForm(EMPTY_FORM);
    setFormError(null);
    setEditingIndex("new");
  };

  const openEdit = (index: number) => {
    const existing = panels[index];
    if (!existing) return;
    setForm({
      id: existing.id,
      name: existing.name,
      description: existing.description ?? "",
      command: existing.command,
      cwd: existing.cwd ?? "",
      port: existing.port !== undefined ? String(existing.port) : "",
    });
    setFormError(null);
    setEditingIndex(index);
  };

  const persistPanels = (next: ReadonlyArray<SidePanelPluginConfig>) => {
    updateScopedSettings({ sidePanels: [...next] });
  };

  const handleSave = () => {
    const name = form.name.trim();
    const idRaw = (form.id.trim() || toSlug(name)).toLowerCase();
    const command = form.command.trim();
    const description = form.description.trim();
    const cwd = form.cwd.trim();
    const portRaw = form.port.trim();

    if (!name) {
      setFormError(gt`Enter a display name for the side panel.`);
      return;
    }
    if (!SIDE_PANEL_PLUGIN_ID_PATTERN.test(idRaw)) {
      setFormError(gt`ID must start with a letter or digit and use only a-z, 0-9, _ or -.`);
      return;
    }
    if (!command) {
      setFormError(gt`Enter the shell command that starts the side panel web server.`);
      return;
    }

    let parsedPort: number | undefined;
    if (portRaw !== "") {
      const num = Number(portRaw);
      if (!Number.isInteger(num) || num < 1024 || num > 65535) {
        setFormError(gt`Port must be an integer between 1024 and 65535.`);
        return;
      }
      parsedPort = num;
    }

    const duplicate = panels.some((entry, index) => entry.id === idRaw && index !== editingIndex);
    if (duplicate) {
      setFormError(gt`A side panel with ID "${{ id: idRaw }}" already exists in this scope.`);
      return;
    }

    const existing = editingIndex === "new" || editingIndex === null ? null : panels[editingIndex];
    const { description: _description, cwd: _cwd, port: _port, ...unedited } = existing ?? {};
    const saved: SidePanelPluginConfig = {
      ...unedited,
      id: SidePanelPluginId.make(idRaw),
      name,
      command,
      ...(description ? { description } : {}),
      ...(cwd ? { cwd } : {}),
      ...(parsedPort !== undefined ? { port: parsedPort } : {}),
    };

    const next =
      editingIndex === "new"
        ? [...panels, saved]
        : panels.map((entry, index) => (index === editingIndex ? saved : entry));
    persistPanels(next);
    setEditingIndex(null);
  };

  const handleRemove = (index: number) => {
    persistPanels(panels.filter((_, candidate) => candidate !== index));
  };

  return (
    <SettingsSection
      title={gt`Side panels`}
      description={gt`Pluggable web processes shown in the right panel that expose WebMCP tools to the thread.`}
      headerAction={
        <Button size="xs" variant="outline" disabled={!canWrite} onClick={openNew}>
          <PlusIcon className="size-3.5" />
          <T>Add side panel</T>
        </Button>
      }
    >
      {panels.length === 0 && repoPanels.length === 0 ? (
        <SettingsRow
          title={gt`No side panels configured`}
          description={gt`Add a command here or declare sidePanels in your repository's t3.json. T3 injects PORT and proxies the web UI locally and remotely.`}
        />
      ) : null}

      {panels.map((panel, index) => (
        <SettingsRow
          key={panel.id}
          title={
            <span className="inline-flex items-center gap-2">
              <BlocksIcon className="size-3.5 text-muted-foreground" />
              <span>{panel.name}</span>
              <Badge variant="outline" size="sm">
                {panel.id}
              </Badge>
              {panel.addedByAgent ? (
                <Badge variant="outline" size="sm">
                  <T>Added by an agent</T>
                </Badge>
              ) : null}
            </span>
          }
          description={<span className="font-mono text-xs">{panel.command}</span>}
          control={
            <div className="flex items-center gap-1">
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={!canWrite}
                aria-label={gt`Edit ${{ name: panel.name }}`}
                onClick={() => openEdit(index)}
              >
                <PencilIcon className="size-3.5" />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={!canWrite}
                aria-label={gt`Remove ${{ name: panel.name }}`}
                onClick={() => handleRemove(index)}
              >
                <Trash2Icon className="size-3.5" />
              </Button>
            </div>
          }
        />
      ))}

      {repoPanels.map((panel) => (
        <SettingsRow
          key={panel.pluginKey}
          title={
            <span className="inline-flex items-center gap-2">
              <BlocksIcon className="size-3.5 text-muted-foreground" />
              <span>{panel.name}</span>
              <Badge variant="outline" size="sm">
                <T>t3.json</T>
              </Badge>
            </span>
          }
          description={<span className="font-mono text-xs">{panel.command}</span>}
          control={
            <span className="text-xs text-muted-foreground">
              {panel.requiresApproval ? <T>Approval required</T> : <T>Approved</T>}
            </span>
          }
        />
      ))}

      <Dialog open={editingIndex !== null} onOpenChange={(open) => !open && setEditingIndex(null)}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editingIndex === "new" ? <T>Add side panel</T> : <T>Edit side panel</T>}
            </DialogTitle>
            <DialogDescription>
              <T>
                T3 runs one subprocess per plugin, injects <Var>{"PORT"}</Var>, proxies HTTP &amp;
                WebSockets for remote access, and bridges WebMCP tools to the thread.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  <T>Name</T>
                </span>
                <Input
                  value={form.name}
                  placeholder={gt`Design Board`}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  <T>ID</T>
                </span>
                <Input
                  value={form.id}
                  placeholder={toSlug(form.name) || "design-board"}
                  onChange={(event) => setForm({ ...form, id: event.target.value })}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  <T>Command</T>
                </span>
                <Input
                  value={form.command}
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- example shell command
                  placeholder="node ./panel.mjs"
                  onChange={(event) => setForm({ ...form, command: event.target.value })}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  <T>Description (optional)</T>
                </span>
                <Input
                  value={form.description}
                  placeholder={gt`Interactive canvas or inspector`}
                  onChange={(event) => setForm({ ...form, description: event.target.value })}
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-foreground">
                    <T>Working directory (optional)</T>
                  </span>
                  <Input
                    value={form.cwd}
                    placeholder="./tools/panel"
                    onChange={(event) => setForm({ ...form, cwd: event.target.value })}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-foreground">
                    <T>Fixed port (optional)</T>
                  </span>
                  <Input
                    value={form.port}
                    placeholder={gt`Auto`}
                    onChange={(event) => setForm({ ...form, port: event.target.value })}
                  />
                </label>
              </div>
              {formError ? <p className="text-xs text-destructive">{formError}</p> : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setEditingIndex(null)}>
              <T>Cancel</T>
            </Button>
            <Button size="sm" onClick={handleSave}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}
