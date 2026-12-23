import { SidePanelPluginConfig, SidePanelPluginId } from "@t3tools/contracts/sidePanel";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { useSidePanelPlugins } from "../../state/sidePanels";
import { textDirection } from "../../textDirection";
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
import { Label } from "../ui/label";
import { useSettingsScope } from "./SettingsScopeContext";
import { scopedSettingsTargetMember } from "./scopedSettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useScopedSettingsWriteAllowed, useUpdateScopedSettings } from "./useScopedSettings";

const decodePluginId = Schema.decodeUnknownOption(SidePanelPluginId);
const decodePort = Schema.decodeUnknownOption(
  Schema.NumberFromString.pipe(Schema.decodeTo(SidePanelPluginConfig.fields.port.schema)),
);

const idFromName = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-_]+$/g, "")
    .slice(0, 64);

/** The local pages of a project, or of every project, that threads can show beside the chat. */
export function SidePanelsSettings() {
  const gt = useGT();
  const { scope, target } = useSettingsScope();
  const canWrite = useScopedSettingsWriteAllowed();
  const updateScopedSettings = useUpdateScopedSettings();
  const panels = target?.settings.sidePanels ?? [];
  const member = target ? scopedSettingsTargetMember(scope, target) : undefined;
  const { plugins } = useSidePanelPlugins(target?.environmentId ?? null, member?.id);
  const repoPanels = plugins.filter(({ source }) => source === "repo");
  const [editing, setEditing] = useState<SidePanelPluginConfig | "new" | null>(null);

  const save = (saved: SidePanelPluginConfig) => {
    updateScopedSettings({
      sidePanels:
        editing === "new"
          ? [...panels, saved]
          : panels.map((panel) => (panel === editing ? saved : panel)),
    });
    setEditing(null);
  };

  return (
    <SettingsSection
      title={gt`Side panels`}
      description={gt`Web pages served by a command on this machine and shown beside a thread. Agents can use the tools a page offers.`}
      headerAction={
        <Button size="xs" variant="outline" disabled={!canWrite} onClick={() => setEditing("new")}>
          <PlusIcon />
          <T>Add side panel</T>
        </Button>
      }
    >
      {panels.length === 0 && repoPanels.length === 0 ? (
        <SettingsRow
          title={gt`No side panels`}
          description={gt`Add a command here or in the repository's t3.json, or ask an agent to build one.`}
        />
      ) : null}
      {panels.map((panel) => (
        <PanelRow
          key={panel.id}
          name={panel.name}
          command={panel.command}
          badge={panel.addedByAgent ? <T>Added by an agent</T> : null}
          control={
            <div className="flex items-center gap-1">
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={!canWrite}
                aria-label={gt`Edit ${{ name: panel.name }}`}
                onClick={() => setEditing(panel)}
              >
                <PencilIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={!canWrite}
                aria-label={gt`Remove ${{ name: panel.name }}`}
                onClick={() =>
                  updateScopedSettings({ sidePanels: panels.filter((entry) => entry !== panel) })
                }
              >
                <Trash2Icon />
              </Button>
            </div>
          }
        />
      ))}
      {repoPanels.map((panel) => (
        <PanelRow
          key={panel.id}
          name={panel.name}
          command={panel.command}
          badge="t3.json"
          control={
            <span className="text-xs text-muted-foreground">
              {panel.approval === null ? <T>Trusted</T> : <T>Not trusted yet</T>}
            </span>
          }
        />
      ))}
      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogPopup className="sm:max-w-lg">
          {editing === null ? null : (
            <SidePanelForm
              panel={editing === "new" ? null : editing}
              takenIds={panels.filter((panel) => panel !== editing).map(({ id }) => id)}
              onSave={save}
              onCancel={() => setEditing(null)}
            />
          )}
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}

function PanelRow(props: {
  readonly name: string;
  readonly command: string;
  readonly badge: ReactNode;
  readonly control: ReactNode;
}) {
  return (
    <SettingsRow
      title={
        <span className="inline-flex min-w-0 items-center gap-2">
          <span className="truncate" dir={textDirection(props.name)}>
            {props.name}
          </span>
          {props.badge ? (
            <Badge variant="outline" size="sm">
              {props.badge}
            </Badge>
          ) : null}
        </span>
      }
      description={
        <span dir="ltr" className="font-mono text-xs wrap-anywhere">
          {props.command}
        </span>
      }
      control={props.control}
    />
  );
}

function SidePanelForm({
  panel,
  takenIds,
  onSave,
  onCancel,
}: {
  /** Null for a new one. */
  readonly panel: SidePanelPluginConfig | null;
  readonly takenIds: ReadonlyArray<SidePanelPluginId>;
  readonly onSave: (panel: SidePanelPluginConfig) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const [fields, setFields] = useState({
    name: panel?.name ?? "",
    command: panel?.command ?? "",
    description: panel?.description ?? "",
    cwd: panel?.cwd ?? "",
    port: panel?.port === undefined ? "" : String(panel.port),
  });
  const [error, setError] = useState<string | null>(null);
  const field = (name: keyof typeof fields) => ({
    value: fields[name],
    onChange: (value: string) => {
      setFields({ ...fields, [name]: value });
      setError(null);
    },
  });

  const submit = () => {
    const name = fields.name.trim();
    const command = fields.command.trim();
    const description = fields.description.trim();
    const cwd = fields.cwd.trim();
    const port = decodePort(fields.port.trim());
    if (name === "" || command === "") return setError(gt`Enter a name and a command.`);
    if (fields.port.trim() !== "" && Option.isNone(port)) {
      return setError(gt`The port must be a number from 1024 to 65535.`);
    }
    // Threads and the panel's stored data go by the id, so it stays when the name changes.
    const id = panel === null ? decodePluginId(idFromName(name)) : Option.some(panel.id);
    if (Option.isNone(id))
      return setError(gt`Use at least one letter from a to z, or a digit, in the name.`);
    if (takenIds.includes(id.value)) {
      return setError(gt`There is already a side panel with this name.`);
    }
    const { description: _description, cwd: _cwd, port: _port, ...kept } = panel ?? {};
    onSave({
      ...kept,
      id: id.value,
      name,
      command,
      ...(description === "" ? {} : { description }),
      ...(cwd === "" ? {} : { cwd }),
      ...(Option.isNone(port) ? {} : { port: port.value }),
    });
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>{panel === null ? <T>Add side panel</T> : <T>Edit side panel</T>}</DialogTitle>
        <DialogDescription>
          <T>
            The command serves a web page on the port in the PORT variable. It keeps its data in the
            folder T3_SIDE_PANEL_STORAGE_DIR names.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-4">
          <Field label={<T>Name</T>} maxLength={80} autoFocus {...field("name")} />
          <Field
            label={<T>Command</T>}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- example shell command
            placeholder="npx vite --host 127.0.0.1 --port $PORT"
            maxLength={4096}
            code
            {...field("command")}
          />
          <Field label={<T>Description (optional)</T>} maxLength={500} {...field("description")} />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label={<T>Folder (optional)</T>}
              placeholder="tools/panel"
              maxLength={512}
              code
              {...field("cwd")}
            />
            <Field
              label={<T>Fixed port (optional)</T>}
              inputMode="numeric"
              code
              {...field("port")}
            />
          </div>
          {error === null ? null : (
            <p role="alert" className="text-xs text-destructive-foreground">
              {error}
            </p>
          )}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button type="submit">
          <T>Save</T>
        </Button>
      </DialogFooter>
    </form>
  );
}

function Field({
  label,
  code = false,
  onChange,
  ...input
}: {
  readonly label: ReactNode;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly maxLength?: number;
  readonly inputMode?: "numeric";
  readonly autoFocus?: boolean;
  /** Text for the machine, which reads left to right in every language. */
  readonly code?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        dir={code ? "ltr" : "auto"}
        {...input}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}
