import { parseCloudMemoryImportJson } from "@t3tools/client-runtime/cloud-memories-cache";
import {
  normalizeCloudMemorySlug,
  type CloudMemory,
  type CloudMemoryRevision,
  type CloudMemoryScope,
} from "@t3tools/contracts/cloudMemories";
import { T, part, plural, useGT } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BookOpenIcon,
  HistoryIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { useState } from "react";
import { RichText } from "../RichText";
import { useDockyardContext } from "../cloud/DockyardOrgSwitcher";
import { getCloudMemoryDetail } from "../cloud/multiplayer/multiplayerApi";
import {
  archiveCloudMemoryOptimistic,
  createCloudMemoryOptimistic,
  deleteCloudMemoryOptimistic,
  importCloudMemoriesAndApply,
  loadCloudMemories,
  restoreCloudMemoryOptimistic,
  updateCloudMemoryOptimistic,
  useCloudMemories,
  useCloudProjects,
} from "../cloud/multiplayer/multiplayerLiveStore";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type ScopeFilter = "all" | CloudMemoryScope;

interface MemoryFormState {
  readonly id: string | null;
  readonly slug: string;
  readonly summary: string;
  readonly body: string;
  readonly rationale: string;
  readonly scope: CloudMemoryScope;
  readonly projectId: string;
  readonly targetUserId: string;
  readonly whenFilesText: string;
}

function emptyForm(defaults: {
  readonly projectId?: string | null;
  readonly defaultTargetUserId?: string;
}): MemoryFormState {
  return {
    id: null,
    slug: "",
    summary: "",
    body: "",
    rationale: "",
    scope: defaults.projectId ? "project" : "org",
    projectId: defaults.projectId ?? "",
    targetUserId: defaults.defaultTargetUserId ?? "",
    whenFilesText: "",
  };
}

function formFromMemory(memory: CloudMemory): MemoryFormState {
  return {
    id: memory.id,
    slug: memory.slug,
    summary: memory.summary,
    body: memory.body,
    rationale: memory.rationale,
    scope: memory.scope,
    projectId: memory.projectId ?? "",
    targetUserId: memory.targetUserId ?? "",
    whenFilesText: memory.whenFiles.join(", "),
  };
}

function parseWhenFilesInput(raw: string): ReadonlyArray<string> {
  return raw
    .split(/[,\n]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function CloudMemoriesSection({
  id,
  cloudProjectId = null,
}: {
  readonly id?: string;
  readonly cloudProjectId?: string | null;
}) {
  const gt = useGT();
  const context = useDockyardContext();
  const memories = useCloudMemories();
  const cloudProjects = useCloudProjects();

  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [busyMemoryId, setBusyMemoryId] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorBusy, setEditorBusy] = useState(false);
  const [form, setForm] = useState<MemoryFormState>(() => emptyForm({ projectId: cloudProjectId }));

  const [historyMemory, setHistoryMemory] = useState<CloudMemory | null>(null);
  const [historyRevisions, setHistoryRevisions] = useState<ReadonlyArray<CloudMemoryRevision>>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [importOpen, setImportOpen] = useState(false);
  const [importJson, setImportJson] = useState("");
  const [importBusy, setImportBusy] = useState(false);

  if (!context) return null;

  const isProjectMode = cloudProjectId !== null;
  const canWrite = context.activeOrg.permissions.includes("threads:write");
  const activeProjects = cloudProjects.filter((project) => project.archivedAt === null);
  const projectById = new Map(cloudProjects.map((project) => [project.id, project] as const));
  const activeMembers = context.members.filter((member) => member.status === "active");

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleMemories = memories.filter((memory) => {
    if (!showArchived && memory.archivedAt !== null) return false;
    if (isProjectMode) {
      if (memory.projectId !== cloudProjectId) return false;
    } else if (scopeFilter !== "all" && memory.scope !== scopeFilter) {
      return false;
    }
    if (normalizedQuery) {
      const hay =
        `${memory.slug}\n${memory.summary}\n${memory.body}\n${memory.authorDisplayName}\n${memory.targetUserDisplayName ?? ""}`.toLowerCase();
      if (!hay.includes(normalizedQuery)) return false;
    }
    return true;
  });

  const openCreateDialog = () => {
    setForm(
      emptyForm({
        projectId: cloudProjectId,
        defaultTargetUserId: activeMembers[0]?.userId ?? context.user.userId,
      }),
    );
    setEditorOpen(true);
  };

  const openEditDialog = (memory: CloudMemory) => {
    setForm(formFromMemory(memory));
    setEditorOpen(true);
  };

  const handleToggleArchived = (checked: boolean) => {
    setShowArchived(checked);
    if (checked) {
      void loadCloudMemories({ force: true, includeArchived: true });
    }
  };

  const handleSaveMemory = async () => {
    const slug = normalizeCloudMemorySlug(form.slug);
    const summary = form.summary.trim();
    const body = form.body.trim();
    if (!slug) {
      toastManager.add({ type: "warning", title: gt`Enter a valid memory slug` });
      return;
    }
    if (!summary || !body) {
      toastManager.add({
        type: "warning",
        title: gt`Summary and memory body are required`,
      });
      return;
    }
    const targetProjectId = form.scope === "org" ? null : form.projectId || cloudProjectId || null;
    if (form.scope === "project" && !targetProjectId) {
      toastManager.add({
        type: "warning",
        title: gt`Select a cloud project for a project memory`,
      });
      return;
    }
    const targetUserId = form.scope === "user" ? form.targetUserId || null : null;
    if (form.scope === "user" && !targetUserId) {
      toastManager.add({
        type: "warning",
        title: gt`Select a teammate for a user-targeted memory`,
      });
      return;
    }
    const whenFiles = parseWhenFilesInput(form.whenFilesText);
    setEditorBusy(true);
    const result = form.id
      ? await updateCloudMemoryOptimistic(form.id, {
          slug,
          summary,
          body,
          rationale: form.rationale.trim(),
          scope: form.scope,
          projectId: targetProjectId,
          targetUserId,
          whenFiles,
        })
      : await createCloudMemoryOptimistic({
          slug,
          summary,
          body,
          rationale: form.rationale.trim(),
          scope: form.scope,
          projectId: targetProjectId,
          targetUserId,
          whenFiles,
        });
    setEditorBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: form.id ? gt`Could not update memory` : gt`Could not create memory`,
        description: result.error,
      });
      return;
    }
    setEditorOpen(false);
  };

  const handleArchive = async (memory: CloudMemory) => {
    setBusyMemoryId(memory.id);
    const result = await archiveCloudMemoryOptimistic(memory.id);
    setBusyMemoryId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not archive memory`,
        description: result.error,
      });
    }
  };

  const handleRestore = async (memory: CloudMemory) => {
    setBusyMemoryId(memory.id);
    const result = await restoreCloudMemoryOptimistic(memory.id);
    setBusyMemoryId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not restore memory`,
        description: result.error,
      });
    }
  };

  const handleDelete = async (memory: CloudMemory) => {
    setBusyMemoryId(memory.id);
    const result = await deleteCloudMemoryOptimistic(memory.id);
    setBusyMemoryId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete memory`,
        description: result.error,
      });
    }
  };

  const handleOpenHistory = async (memory: CloudMemory) => {
    setHistoryMemory(memory);
    setHistoryRevisions([]);
    setHistoryLoading(true);
    const result = await getCloudMemoryDetail(memory.id);
    setHistoryLoading(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not load memory history`,
        description: result.error,
      });
      return;
    }
    setHistoryRevisions(result.data.revisions);
  };

  const handleImport = async () => {
    const parsed = parseCloudMemoryImportJson(importJson);
    if (!parsed.ok) {
      const description =
        parsed.errorCode === "invalid_json"
          ? gt`Input is not valid JSON.`
          : parsed.errorCode === "invalid_shape"
            ? gt`Expected a JSON array or an object with a memories array.`
            : gt`No active memories with slug, summary, and body were found.`;
      toastManager.add({
        type: "error",
        title: gt`Could not parse memories JSON`,
        description,
      });
      return;
    }
    setImportBusy(true);
    const result = await importCloudMemoriesAndApply(parsed.entries);
    setImportBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not import memories`,
        description: result.error,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`${plural(
        { count: result.data.imported.length },
        {
          one: part`Imported ${{ count: result.data.imported.length }} memory`,
          other: part`Imported ${{ count: result.data.imported.length }} memories`,
        },
      )}`,
      ...(result.data.skipped > 0
        ? {
            description: gt`${plural(
              { count: result.data.skipped },
              {
                one: part`Skipped ${{ count: result.data.skipped }} existing or invalid entry.`,
                other: part`Skipped ${{ count: result.data.skipped }} existing or invalid entries.`,
              },
            )}`,
          }
        : {}),
    });
    setImportJson("");
    setImportOpen(false);
  };

  return (
    <>
      <SettingsSection id={id} title={isProjectMode ? gt`Project memories` : gt`Cloud memories`}>
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-1.5">
              <BookOpenIcon className="size-3.5 text-muted-foreground" aria-hidden />
              <span>
                {isProjectMode
                  ? gt`Shared guidance for this project`
                  : gt`Shared memories for ${{ org: context.activeOrg.name }}`}
              </span>
            </span>
          }
          description={
            isProjectMode
              ? gt`Injected automatically into agent threads for this cloud project, including live running turns.`
              : gt`Automatically injected into matching threads across your organization. Teammates can also add memories targeted to each other.`
          }
          control={
            canWrite ? (
              <div className="flex flex-wrap items-center gap-2">
                {!isProjectMode ? (
                  <Button size="sm" variant="outline" onClick={() => setImportOpen(true)}>
                    <UploadIcon className="size-3.5" aria-hidden />
                    <T>Import JSON</T>
                  </Button>
                ) : null}
                <Button size="sm" variant="outline" onClick={openCreateDialog}>
                  <PlusIcon className="size-3.5" aria-hidden />
                  <T>Add memory</T>
                </Button>
              </div>
            ) : null
          }
        >
          <div className="space-y-3 pb-2 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                size="sm"
                className="min-w-44 flex-1"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.currentTarget.value)}
                placeholder={gt`Filter memories by slug, summary, or author…`}
                aria-label={gt`Filter memories`}
              />
              {!isProjectMode ? (
                <Select
                  value={scopeFilter}
                  onValueChange={(value) => {
                    if (
                      value === "all" ||
                      value === "org" ||
                      value === "project" ||
                      value === "user"
                    ) {
                      setScopeFilter(value);
                    }
                  }}
                >
                  <SelectTrigger size="sm" className="w-36" aria-label={gt`Filter memory scope`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup align="end">
                    <SelectItem value="all">
                      <T>All scopes</T>
                    </SelectItem>
                    <SelectItem value="org">
                      <T>Organization</T>
                    </SelectItem>
                    <SelectItem value="project">
                      <T>Project</T>
                    </SelectItem>
                    <SelectItem value="user">
                      <T>Teammates</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              ) : null}
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={showArchived}
                  onCheckedChange={(checked) => handleToggleArchived(Boolean(checked))}
                  aria-label={gt`Show archived memories`}
                />
                <T>Show archived</T>
              </label>
            </div>

            {visibleMemories.length === 0 ? (
              <p className="rounded-md border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
                {normalizedQuery
                  ? gt`No memories match your filter.`
                  : isProjectMode
                    ? gt`No cloud memories for this project yet.`
                    : gt`No cloud memories yet. Add one to share rules, quirks, or teammate preferences across threads.`}
              </p>
            ) : (
              <div className="space-y-2">
                {visibleMemories.map((memory) => {
                  const project = memory.projectId ? projectById.get(memory.projectId) : null;
                  const isArchived = memory.archivedAt !== null;
                  const isBusy = busyMemoryId === memory.id;
                  return (
                    <div
                      key={memory.id}
                      className="rounded-md border border-border/60 px-3 py-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-medium text-foreground">
                              {memory.slug}
                            </span>
                            <Badge variant="outline" size="sm">
                              {memory.scope === "org"
                                ? gt`Org`
                                : memory.scope === "project"
                                  ? (project?.title ?? gt`Project`)
                                  : gt`For ${{
                                      name:
                                        memory.targetUserDisplayName ??
                                        memory.targetUserId ??
                                        gt`teammate`,
                                    }}`}
                            </Badge>
                            {memory.scope === "user" && project ? (
                              <Badge variant="outline" size="sm">
                                {project.title}
                              </Badge>
                            ) : null}
                            {memory.whenFiles.map((pattern) => (
                              <Badge key={pattern} variant="secondary" size="sm">
                                {pattern}
                              </Badge>
                            ))}
                            {isArchived ? (
                              <Badge variant="warning" size="sm">
                                <T>Archived</T>
                              </Badge>
                            ) : null}
                          </div>
                          <RichText
                            text={memory.summary}
                            className="font-medium text-foreground/90"
                          />
                          <RichText text={memory.body} className="text-muted-foreground" />
                          <p className="text-2xs text-muted-foreground/80">
                            {gt`Added by ${{ author: memory.authorDisplayName }} · r${{
                              revision: memory.revision,
                            }}`}
                            {memory.updatedByDisplayName !== memory.authorDisplayName
                              ? ` · ${gt`Edited by ${{ editor: memory.updatedByDisplayName }}`}`
                              : ""}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt`View history for ${{ slug: memory.slug }}`}
                            onClick={() => void handleOpenHistory(memory)}
                          >
                            <HistoryIcon className="size-3.5" aria-hidden />
                          </Button>
                          {canWrite ? (
                            <>
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                disabled={isBusy}
                                aria-label={gt`Edit ${{ slug: memory.slug }}`}
                                onClick={() => openEditDialog(memory)}
                              >
                                <PencilIcon className="size-3.5" aria-hidden />
                              </Button>
                              {isArchived ? (
                                <>
                                  <Button
                                    size="icon-xs"
                                    variant="ghost"
                                    disabled={isBusy}
                                    aria-label={gt`Restore ${{ slug: memory.slug }}`}
                                    onClick={() => void handleRestore(memory)}
                                  >
                                    <ArchiveRestoreIcon className="size-3.5" aria-hidden />
                                  </Button>
                                  <Button
                                    size="icon-xs"
                                    variant="ghost-destructive"
                                    disabled={isBusy}
                                    aria-label={gt`Delete ${{ slug: memory.slug }}`}
                                    onClick={() => void handleDelete(memory)}
                                  >
                                    <Trash2Icon className="size-3.5" aria-hidden />
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  disabled={isBusy}
                                  aria-label={gt`Archive ${{ slug: memory.slug }}`}
                                  onClick={() => void handleArchive(memory)}
                                >
                                  <ArchiveIcon className="size-3.5" aria-hidden />
                                </Button>
                              )}
                            </>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </SettingsRow>
      </SettingsSection>

      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{form.id ? gt`Edit cloud memory` : gt`Add cloud memory`}</DialogTitle>
            <DialogDescription>
              <T>
                Memories are automatically injected into matching agent threads and pushed live to
                active turns.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              <div className="space-y-1">
                <label className="text-xs font-medium" htmlFor="cloud-memory-slug">
                  <T>Slug</T>
                </label>
                <Input
                  id="cloud-memory-slug"
                  size="sm"
                  value={form.slug}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setForm((current) => ({ ...current, slug: value }));
                  }}
                  placeholder="no-coauthor-trailers"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-medium">
                    <T>Scope</T>
                  </label>
                  <Select
                    value={form.scope}
                    onValueChange={(value) => {
                      if (value === "org" || value === "project" || value === "user") {
                        setForm((current) => ({
                          ...current,
                          scope: value,
                          projectId:
                            value === "org"
                              ? ""
                              : current.projectId || cloudProjectId || activeProjects[0]?.id || "",
                          targetUserId:
                            value === "user"
                              ? current.targetUserId ||
                                activeMembers[0]?.userId ||
                                context.user.userId
                              : "",
                        }));
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Memory scope`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="org">
                        <T>Organization-wide</T>
                      </SelectItem>
                      <SelectItem value="project">
                        <T>Cloud project</T>
                      </SelectItem>
                      <SelectItem value="user">
                        <T>Specific teammate</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>

                {form.scope === "user" ? (
                  <div className="space-y-1">
                    <label className="text-xs font-medium">
                      <T>Teammate</T>
                    </label>
                    <Select
                      value={form.targetUserId}
                      onValueChange={(value) =>
                        setForm((current) => ({ ...current, targetUserId: value ?? "" }))
                      }
                    >
                      <SelectTrigger size="sm" aria-label={gt`Target teammate`}>
                        <SelectValue placeholder={gt`Choose teammate…`} />
                      </SelectTrigger>
                      <SelectPopup>
                        {activeMembers.map((member) => (
                          <SelectItem key={member.userId} value={member.userId}>
                            {member.displayName} (@{member.login})
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}

                {form.scope === "project" ||
                (form.scope === "user" && activeProjects.length > 0) ? (
                  <div className="space-y-1">
                    <label className="text-xs font-medium">
                      {form.scope === "project" ? gt`Project` : gt`Project (optional)`}
                    </label>
                    <Select
                      value={form.projectId || "__all__"}
                      onValueChange={(value) =>
                        setForm((current) => ({
                          ...current,
                          projectId: !value || value === "__all__" ? "" : value,
                        }))
                      }
                    >
                      <SelectTrigger size="sm" aria-label={gt`Cloud project`}>
                        <SelectValue placeholder={gt`Choose project…`} />
                      </SelectTrigger>
                      <SelectPopup>
                        {form.scope === "user" ? (
                          <SelectItem value="__all__">
                            <T>All projects</T>
                          </SelectItem>
                        ) : null}
                        {activeProjects.map((project) => (
                          <SelectItem key={project.id} value={project.id}>
                            {project.repoFullName
                              ? `${project.title} (${project.repoFullName})`
                              : project.title}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
              </div>

              <div className="space-y-1">
                <label className="text-xs font-medium" htmlFor="cloud-memory-summary">
                  <T>When it applies (summary)</T>
                </label>
                <Input
                  id="cloud-memory-summary"
                  size="sm"
                  value={form.summary}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setForm((current) => ({ ...current, summary: value }));
                  }}
                  placeholder={gt`Short trigger describing when an agent should apply this memory`}
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-medium" htmlFor="cloud-memory-body">
                  <T>Memory body</T>
                </label>
                <Textarea
                  id="cloud-memory-body"
                  size="sm"
                  rows={4}
                  value={form.body}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setForm((current) => ({ ...current, body: value }));
                  }}
                  placeholder={gt`The exact rule, preference, quirk, or workaround to follow`}
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-medium" htmlFor="cloud-memory-when-files">
                  <T>File globs (optional)</T>
                </label>
                <Input
                  id="cloud-memory-when-files"
                  size="sm"
                  value={form.whenFilesText}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setForm((current) => ({ ...current, whenFilesText: value }));
                  }}
                  placeholder={gt`e.g. Cargo.toml, *.rs, package.json`}
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-medium" htmlFor="cloud-memory-rationale">
                  <T>Why this exists (optional)</T>
                </label>
                <Input
                  id="cloud-memory-rationale"
                  size="sm"
                  value={form.rationale}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setForm((current) => ({ ...current, rationale: value }));
                  }}
                  placeholder={gt`Context or bug link recorded in revision history`}
                />
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button size="sm" variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button size="sm" disabled={editorBusy} onClick={() => void handleSaveMemory()}>
              {editorBusy ? <Spinner aria-hidden /> : null}
              {form.id ? gt`Save changes` : gt`Add memory`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={historyMemory !== null}
        onOpenChange={(open) => {
          if (!open) setHistoryMemory(null);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              {historyMemory ? gt`History: ${{ slug: historyMemory.slug }}` : gt`Memory history`}
            </DialogTitle>
            <DialogDescription>
              <T>Every edit, archive, and restore recorded for this cloud memory.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-2">
              {historyLoading ? (
                <div className="flex items-center justify-center py-6">
                  <Spinner aria-hidden />
                </div>
              ) : historyRevisions.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No revision history recorded.</T>
                </p>
              ) : (
                historyRevisions.map((rev) => (
                  <div
                    key={rev.id}
                    className="space-y-1 rounded-md border border-border/60 px-3 py-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">
                        r{rev.revision} · {rev.action} · {rev.editorDisplayName}
                      </span>
                      <span className="text-2xs text-muted-foreground">
                        {new Date(rev.createdAt).toLocaleString()}
                      </span>
                    </div>
                    <p className="text-foreground/90">{rev.summary}</p>
                    {rev.reason ? (
                      <p className="text-2xs text-muted-foreground">
                        {gt`Reason: ${{ reason: rev.reason }}`}
                      </p>
                    ) : null}
                  </div>
                ))
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button size="sm" variant="outline" />}>
              <T>Close</T>
            </DialogClose>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Import memories from JSON</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Paste JSON exported from Hotbed (`hotbed memory ls --json`) or an array of memory
                objects. Existing slugs are skipped automatically.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-2">
              <Textarea
                size="sm"
                rows={8}
                value={importJson}
                onChange={(event) => setImportJson(event.currentTarget.value)}
                placeholder={gt`Paste a JSON array or Hotbed memory export…`}
                aria-label={gt`Memories JSON`}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button size="sm" variant="outline" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button
              size="sm"
              disabled={importBusy || !importJson.trim()}
              onClick={() => void handleImport()}
            >
              {importBusy ? <Spinner aria-hidden /> : null}
              <T>Import</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
