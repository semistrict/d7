import {
  cloudReviewCommitRange,
  cloudReviewCountsSummary,
  cloudReviewStateLabel,
  cloudReviewTriageSummary,
  sortCloudReviews,
} from "@t3tools/client-runtime/cloud-reviews";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_CLOUD_REVIEWER,
  type CloudReview,
  type CloudReviewDefaultReviewer,
} from "@t3tools/contracts/cloudReviews";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { textDirection } from "~/textDirection";
import { CloudReviewDetailDialog } from "../chat/CloudReviewDetailDialog";
import { useDockyardContext } from "../cloud/DockyardOrgSwitcher";
import {
  getCloudReviewSettings,
  updateCloudReviewSettings,
} from "../cloud/multiplayer/multiplayerApi";
import { loadCloudReviews, useCloudReviews } from "../cloud/multiplayer/multiplayerLiveStore";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { DefaultReviewerPicker } from "./CloudReviewSettingsSection";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";

type StateFilter = "all" | "active" | "closed";

export function CloudReviewsSection({
  id,
  cloudProjectId,
  environmentId,
  localProjectId = null,
}: {
  readonly id?: string;
  readonly cloudProjectId: string;
  readonly environmentId: EnvironmentId;
  readonly localProjectId?: ProjectId | null | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const context = useDockyardContext();
  const allReviews = useCloudReviews();

  const [stateFilter, setStateFilter] = useState<StateFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(null);

  const [reviewer, setReviewer] = useState<CloudReviewDefaultReviewer>(DEFAULT_CLOUD_REVIEWER);
  const [inherited, setInherited] = useState(true);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads project-scoped reviews and default reviewer setting from Dockyard 7 when the linked project changes
  useEffect(() => {
    let cancelled = false;
    void loadCloudReviews({ projectId: cloudProjectId });
    void getCloudReviewSettings(cloudProjectId).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setReviewer(res.data.defaultReviewer);
        setInherited(res.data.inherited ?? true);
        setSettingsError(null);
      } else {
        setSettingsError(res.error);
      }
      setSettingsLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [cloudProjectId]);

  if (!context) return null;

  const canManageProject =
    context.activeOrg.isAdmin ||
    context.activeOrg.permissions.includes("projects:manage") ||
    context.activeOrg.permissions.includes("org:manage");

  const projectReviews = sortCloudReviews(
    allReviews.filter((review) => review.projectId === cloudProjectId),
  );
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleReviews = projectReviews.filter((review) => {
    if (stateFilter === "active") {
      if (review.state === "closed" || review.state === "cancelled") return false;
    } else if (stateFilter === "closed") {
      if (review.state !== "closed" && review.state !== "cancelled") return false;
    }
    if (normalizedQuery) {
      const hay =
        `${review.id}\n${review.title}\n${review.branch ?? ""}\n${review.summary ?? ""}\n${review.model ?? ""}`.toLowerCase();
      if (!hay.includes(normalizedQuery)) return false;
    }
    return true;
  });

  const selectedReview: CloudReview | null =
    selectedReviewId !== null
      ? (projectReviews.find((review) => review.id === selectedReviewId) ?? null)
      : null;

  async function saveProjectReviewer(next: CloudReviewDefaultReviewer | null) {
    setSavingSettings(true);
    const res = await updateCloudReviewSettings(next, cloudProjectId);
    setSavingSettings(false);
    if (res.ok) {
      setReviewer(res.data.defaultReviewer);
      setInherited(res.data.inherited ?? next === null);
    } else {
      toastManager.add({
        type: "error",
        title:
          next === null
            ? gt`Could not reset project default review model`
            : gt`Could not save project default review model`,
        description: res.error,
      });
    }
  }

  return (
    <>
      <SettingsSection id={id} title={gt`Cloud reviews`}>
        <SettingsRow
          title={gt`Default review model`}
          description={
            inherited
              ? gt`Inheriting the organization default reviewer for code reviews in this project.`
              : gt`Project override for code reviews requested in this project.`
          }
          resetAction={
            settingsLoaded && !settingsError && !inherited && canManageProject ? (
              <SettingResetButton
                ariaLabel={gt`Reset project default review model to organization default`}
                onClick={() => void saveProjectReviewer(null)}
              />
            ) : null
          }
          control={
            !settingsLoaded ? (
              <span className="text-sm text-muted-foreground">
                <T>Loading…</T>
              </span>
            ) : settingsError ? (
              <span className="text-sm text-muted-foreground">{settingsError}</span>
            ) : (
              <DefaultReviewerPicker
                environmentId={environmentId}
                localProjectId={localProjectId}
                reviewer={reviewer}
                disabled={savingSettings || !canManageProject}
                settingLabel={gt`Default review model`}
                onChange={(next) => void saveProjectReviewer(next)}
              />
            )
          }
        />

        <SettingsRow
          title={gt`Project reviews`}
          description={gt`Code reviews stored in Dockyard 7 for this project.`}
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <div className="w-40">
                <Input
                  size="sm"
                  aria-label={gt`Search project reviews`}
                  placeholder={gt`Search reviews…`}
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                />
              </div>
              <Select
                value={stateFilter}
                onValueChange={(value) => {
                  if (value === "all" || value === "active" || value === "closed") {
                    setStateFilter(value);
                  }
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Filter reviews by state`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup align="end">
                  <SelectItem value="all">{gt`All states`}</SelectItem>
                  <SelectItem value="active">{gt`Active`}</SelectItem>
                  <SelectItem value="closed">{gt`Closed`}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        >
          {visibleReviews.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0 pb-1">
              {visibleReviews.map((review) => {
                const counts = cloudReviewCountsSummary(review, m);
                const triage = cloudReviewTriageSummary(review, m);
                const range = cloudReviewCommitRange(review);
                return (
                  <li key={review.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedReviewId(review.id)}
                      className="flex w-full cursor-pointer items-start justify-between gap-3 rounded-lg border border-border/60 bg-card/40 px-3 py-2 text-left transition-colors hover:bg-accent/50"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className="truncate text-sm font-medium text-foreground"
                            dir={textDirection(review.title)}
                          >
                            {review.title}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
                          <span dir="ltr" className="font-mono">
                            {review.id}
                          </span>
                          <span>·</span>
                          <span>{counts}</span>
                          {triage ? (
                            <>
                              <span>·</span>
                              <span>{triage}</span>
                            </>
                          ) : null}
                          {review.branch ? (
                            <>
                              <span>·</span>
                              <span dir="ltr" className="font-mono">
                                {review.branch}
                              </span>
                            </>
                          ) : null}
                          {range ? (
                            <>
                              <span>·</span>
                              <span dir="ltr" className="font-mono">
                                {range}
                              </span>
                            </>
                          ) : null}
                        </div>
                      </div>
                      <Badge variant="outline" size="sm">
                        {cloudReviewStateLabel(review.state, m)}
                      </Badge>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="pb-1 text-xs text-muted-foreground">
              {projectReviews.length === 0 ? (
                <T>No reviews recorded for this project yet.</T>
              ) : (
                <T>No reviews match the current filter.</T>
              )}
            </p>
          )}
        </SettingsRow>
      </SettingsSection>

      {selectedReview ? (
        <CloudReviewDetailDialog
          environmentId={environmentId}
          review={selectedReview}
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setSelectedReviewId(null);
          }}
          onMutated={() => void loadCloudReviews({ force: true, projectId: cloudProjectId })}
        />
      ) : null}
    </>
  );
}
