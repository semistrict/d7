import { reconcileCloudAndLocalProjects } from "@t3tools/client-runtime/cloud-projects";
import { cloudProjectRepoInfoFromIdentity } from "@t3tools/contracts/cloudProjects";
import { T, useGT, plural, part } from "gt-react";
import { CloudIcon, Link2Icon, PlusIcon, Unlink2Icon } from "lucide-react";
import { useState } from "react";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { useDockyardContext } from "../cloud/DockyardOrgSwitcher";
import {
  bindCloudProjectCheckoutOptimistic,
  createCloudProjectOptimistic,
  unbindCloudProjectCheckoutOptimistic,
  updateCloudProjectOptimistic,
  useCloudProjects,
} from "../cloud/multiplayer/multiplayerLiveStore";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function ProjectCloudSection({
  group,
  allMembers,
}: {
  readonly group: SidebarProjectSnapshot;
  readonly allMembers: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const gt = useGT();
  const context = useDockyardContext();
  const cloudProjects = useCloudProjects();
  const [selectedCloudId, setSelectedCloudId] = useState<string>("");
  const [busy, setBusy] = useState(false);

  if (!context || group.isScratch) return null;

  const canWrite = context.activeOrg.permissions.includes("threads:write");
  const reconciled = reconcileCloudAndLocalProjects(cloudProjects, allMembers);
  const linkedProject =
    allMembers.map((member) => reconciled.forLocal(member)).find((project) => project !== null) ??
    null;

  const primaryMember = allMembers[0];
  const primaryRepo = cloudProjectRepoInfoFromIdentity(primaryMember?.repositoryIdentity);

  const handleCreateAndLink = async () => {
    if (!primaryMember || busy) return;
    setBusy(true);
    const created = await createCloudProjectOptimistic({
      title: group.displayName,
      repoCanonicalKey: primaryRepo.repoCanonicalKey,
      repoFullName: primaryRepo.repoFullName,
      remoteUrl: primaryRepo.remoteUrl,
      projectIcon: group.projectIcon ?? null,
      scripts: primaryMember.scripts,
      defaultThreadEnvMode: primaryMember.defaultThreadEnvMode ?? null,
    });
    if (!created.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not create cloud project`,
        description: created.error,
      });
      setBusy(false);
      return;
    }
    const bound = await bindCloudProjectCheckoutOptimistic(created.data.project.id, {
      environmentId: primaryMember.environmentId,
      localProjectId: primaryMember.id,
      machineLabel: primaryMember.environmentLabel ?? null,
      workspaceRoot: primaryMember.workspaceRoot,
      repoCanonicalKey: primaryRepo.repoCanonicalKey,
      repoFullName: primaryRepo.repoFullName,
    });
    if (!bound.ok) {
      toastManager.add({
        type: "error",
        title: gt`Created cloud project, but failed to link checkout`,
        description: bound.error,
      });
    }
    setBusy(false);
  };

  const handleLinkExisting = async (projectId: string) => {
    if (!primaryMember || !projectId || busy) return;
    setBusy(true);
    const bound = await bindCloudProjectCheckoutOptimistic(projectId, {
      environmentId: primaryMember.environmentId,
      localProjectId: primaryMember.id,
      machineLabel: primaryMember.environmentLabel ?? null,
      workspaceRoot: primaryMember.workspaceRoot,
      repoCanonicalKey: primaryRepo.repoCanonicalKey,
      repoFullName: primaryRepo.repoFullName,
    });
    if (!bound.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not link checkout`,
        description: bound.error,
      });
    } else {
      setSelectedCloudId("");
    }
    setBusy(false);
  };

  const handleUnlink = async (environmentId: string, localProjectId: string) => {
    if (!linkedProject || busy) return;
    setBusy(true);
    const result = await unbindCloudProjectCheckoutOptimistic(linkedProject.id, {
      environmentId,
      localProjectId,
    });
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not unlink checkout`,
        description: result.error,
      });
    }
    setBusy(false);
  };

  const saveField = async (
    patch: Parameters<typeof updateCloudProjectOptimistic>[1],
    failureTitle: string,
  ) => {
    if (!linkedProject) return;
    const result = await updateCloudProjectOptimistic(linkedProject.id, patch);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: result.error,
      });
    }
  };

  const activeCloudProjects = cloudProjects.filter((project) => project.archivedAt === null);

  return (
    <SettingsSection title={gt`Cloud project`}>
      {linkedProject ? (
        <>
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-1.5">
                <CloudIcon className="size-3.5 text-muted-foreground" aria-hidden />
                <span>{linkedProject.title}</span>
                {linkedProject.repoFullName ? (
                  <Badge variant="outline" size="sm">
                    {linkedProject.repoFullName}
                  </Badge>
                ) : null}
              </span>
            }
            description={gt`Shared across ${{ org: context.activeOrg.name }} · ${plural(
              { count: linkedProject.checkouts.length },
              {
                one: part`${{ count: linkedProject.checkouts.length }} linked checkout`,
                other: part`${{ count: linkedProject.checkouts.length }} linked checkouts`,
              },
            )}`}
          />
          <SettingsRow
            title={gt`Description`}
            description={gt`Shared context shown to teammates and agents working on this project.`}
            control={
              <Textarea
                key={`${linkedProject.id}:desc:${linkedProject.description}`}
                size="sm"
                rows={2}
                className="w-full sm:w-80"
                aria-label={gt`Cloud project description`}
                disabled={!canWrite}
                defaultValue={linkedProject.description}
                placeholder={gt`What this project is and how the team uses it…`}
                onBlur={(event) => {
                  const next = event.currentTarget.value.trim();
                  if (next !== linkedProject.description) {
                    void saveField(
                      { description: next },
                      gt`Failed to update cloud project description`,
                    );
                  }
                }}
              />
            }
          />
          <SettingsRow
            title={gt`Default branch`}
            description={gt`Default base branch for shared worktrees and cloud checkouts.`}
            control={
              <Input
                key={`${linkedProject.id}:branch:${linkedProject.defaultBranch ?? ""}`}
                size="sm"
                className="w-full sm:w-64"
                aria-label={gt`Default branch`}
                disabled={!canWrite}
                defaultValue={linkedProject.defaultBranch ?? ""}
                placeholder="main"
                onBlur={(event) => {
                  const next = event.currentTarget.value.trim() || null;
                  if (next !== linkedProject.defaultBranch) {
                    void saveField({ defaultBranch: next }, gt`Failed to update default branch`);
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
            }
          />
          <SettingsRow
            title={gt`Remote URL`}
            description={gt`Repository URL teammates and cloud environments use to clone this project.`}
            control={
              <Input
                key={`${linkedProject.id}:remote:${linkedProject.remoteUrl ?? ""}`}
                size="sm"
                className="w-full sm:w-80"
                aria-label={gt`Remote URL`}
                disabled={!canWrite}
                defaultValue={linkedProject.remoteUrl ?? ""}
                placeholder="https://github.com/org/repo.git"
                onBlur={(event) => {
                  const next = event.currentTarget.value.trim() || null;
                  if (next !== linkedProject.remoteUrl) {
                    void saveField({ remoteUrl: next }, gt`Failed to update remote URL`);
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
            }
          />
          {linkedProject.checkouts.length > 0 ? (
            <SettingsRow
              title={gt`Organization checkouts`}
              description={gt`Machines linked to this cloud project across your organization.`}
            >
              <div className="space-y-2 pb-1">
                {linkedProject.checkouts.map((checkout) => {
                  const isOwn = checkout.ownerUserId === context.user.userId;
                  return (
                    <div
                      key={checkout.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 px-2.5 py-1.5 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 font-medium">
                          <span className="truncate">
                            {checkout.machineLabel ?? checkout.environmentId}
                          </span>
                          <span className="text-muted-foreground">
                            · {checkout.ownerDisplayName}
                          </span>
                          <Badge variant="outline" size="sm">
                            {checkout.bindingSource === "manual" ? gt`Manual` : gt`Auto`}
                          </Badge>
                        </div>
                        {checkout.workspaceRoot ? (
                          <div dir="ltr" className="truncate text-muted-foreground">
                            {checkout.workspaceRoot}
                          </div>
                        ) : null}
                      </div>
                      {isOwn && canWrite ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void handleUnlink(checkout.environmentId, checkout.localProjectId)
                          }
                        >
                          <Unlink2Icon className="size-3" aria-hidden />
                          <T>Unlink</T>
                        </Button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </SettingsRow>
          ) : null}
        </>
      ) : (
        <SettingsRow
          title={gt`Not linked to a cloud project`}
          description={gt`Link this checkout to an organization cloud project to share metadata, scripts, and memories across machines and teammates.`}
          control={
            canWrite ? (
              <div className="flex flex-wrap items-center gap-2">
                {activeCloudProjects.length > 0 ? (
                  <div className="flex items-center gap-1.5">
                    <Select
                      value={selectedCloudId}
                      onValueChange={(value) => setSelectedCloudId(value ?? "")}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-44"
                        aria-label={gt`Choose cloud project`}
                      >
                        <SelectValue placeholder={gt`Link existing…`} />
                      </SelectTrigger>
                      <SelectPopup align="end">
                        {activeCloudProjects.map((project) => (
                          <SelectItem key={project.id} value={project.id}>
                            {project.repoFullName
                              ? `${project.title} (${project.repoFullName})`
                              : project.title}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!selectedCloudId || busy}
                      onClick={() => void handleLinkExisting(selectedCloudId)}
                    >
                      <Link2Icon className="size-3.5" aria-hidden />
                      <T>Link</T>
                    </Button>
                  </div>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleCreateAndLink()}
                >
                  {busy ? <Spinner aria-hidden /> : <PlusIcon className="size-3.5" aria-hidden />}
                  <T>Create cloud project</T>
                </Button>
              </div>
            ) : null
          }
        />
      )}
    </SettingsSection>
  );
}
