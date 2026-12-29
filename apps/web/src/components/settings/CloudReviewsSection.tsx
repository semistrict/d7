import {
  cloudReviewCommitRange,
  cloudReviewCountsSummary,
  cloudReviewStateLabel,
  cloudReviewTriageSummary,
  sortCloudReviews,
} from "@t3tools/client-runtime/cloud-reviews";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_CLOUD_REVIEWER,
  type CloudReview,
  type CloudReviewOptionValue,
} from "@t3tools/contracts/cloudReviews";
import { T, useGT, useMessages } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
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
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type StateFilter = "all" | "active" | "closed";

export function CloudReviewsSection({
  id,
  cloudProjectId,
  environmentId,
}: {
  readonly id?: string;
  readonly cloudProjectId: string;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const context = useDockyardContext();
  const allReviews = useCloudReviews();

  const [stateFilter, setStateFilter] = useState<StateFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(null);

  const [providerInstanceId, setProviderInstanceId] = useState(
    DEFAULT_CLOUD_REVIEWER.providerInstanceId,
  );
  const [model, setModel] = useState(DEFAULT_CLOUD_REVIEWER.model);
  const [storedOptions, setStoredOptions] = useState<
    Readonly<Record<string, CloudReviewOptionValue>> | undefined
  >(undefined);
  const [inherited, setInherited] = useState(true);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads project-scoped reviews and default reviewer setting from Dockyard 7 when the linked project changes
  useEffect(() => {
    let cancelled = false;
    void loadCloudReviews({ projectId: cloudProjectId });
    void getCloudReviewSettings(cloudProjectId).then((res) => {
      if (cancelled || !res.ok) return;
      setProviderInstanceId(res.data.defaultReviewer.providerInstanceId);
      setModel(res.data.defaultReviewer.model);
      setStoredOptions(res.data.defaultReviewer.options);
      setInherited(res.data.inherited ?? true);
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
        `#${review.number}\n${review.title}\n${review.branch ?? ""}\n${review.summary ?? ""}\n${review.model ?? ""}`.toLowerCase();
      if (!hay.includes(normalizedQuery)) return false;
    }
    return true;
  });

  const selectedReview: CloudReview | null =
    selectedReviewId !== null
      ? (projectReviews.find((review) => review.id === selectedReviewId) ?? null)
      : null;

  async function handleSaveProjectReviewer() {
    const cleanProvider = providerInstanceId.trim();
    const cleanModel = model.trim();
    if (!cleanProvider || !cleanModel) {
      toastManager.add({
        type: "error",
        title: gt`Provider and model are required`,
      });
      return;
    }
    setSavingSettings(true);
    const res = await updateCloudReviewSettings(
      {
        providerInstanceId: cleanProvider,
        model: cleanModel,
        ...(storedOptions && Object.keys(storedOptions).length > 0
          ? { options: storedOptions }
          : {}),
      },
      cloudProjectId,
    );
    setSavingSettings(false);
    if (res.ok) {
      setProviderInstanceId(res.data.defaultReviewer.providerInstanceId);
      setModel(res.data.defaultReviewer.model);
      setStoredOptions(res.data.defaultReviewer.options);
      setInherited(res.data.inherited ?? false);
      toastManager.add({
        type: "success",
        title: gt`Saved project default reviewer`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not save project default reviewer`,
        description: res.error,
      });
    }
  }

  async function handleResetProjectReviewer() {
    setSavingSettings(true);
    const res = await updateCloudReviewSettings(null, cloudProjectId);
    setSavingSettings(false);
    if (res.ok) {
      setProviderInstanceId(res.data.defaultReviewer.providerInstanceId);
      setModel(res.data.defaultReviewer.model);
      setStoredOptions(res.data.defaultReviewer.options);
      setInherited(res.data.inherited ?? true);
      toastManager.add({
        type: "success",
        title: gt`Using organization default reviewer`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not reset project default reviewer`,
        description: res.error,
      });
    }
  }

  return (
    <>
      <SettingsSection id={id} title={gt`Cloud reviews`}>
        <SettingsRow
          title={gt`Default reviewer`}
          description={
            inherited
              ? gt`Inheriting organization default for d7_review_request in this project.`
              : gt`Project-specific reviewer override for d7_review_request.`
          }
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <div className="w-36">
                <Input
                  size="sm"
                  dir="ltr"
                  aria-label={gt`Project default reviewer provider`}
                  placeholder={DEFAULT_CLOUD_REVIEWER.providerInstanceId}
                  value={providerInstanceId}
                  disabled={!settingsLoaded || savingSettings || !canManageProject}
                  onChange={(event) => setProviderInstanceId(event.target.value)}
                />
              </div>
              <div className="w-44">
                <Input
                  size="sm"
                  dir="ltr"
                  aria-label={gt`Project default reviewer model`}
                  placeholder={DEFAULT_CLOUD_REVIEWER.model}
                  value={model}
                  disabled={!settingsLoaded || savingSettings || !canManageProject}
                  onChange={(event) => setModel(event.target.value)}
                />
              </div>
              {canManageProject ? (
                <>
                  {!inherited ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!settingsLoaded || savingSettings}
                      onClick={() => void handleResetProjectReviewer()}
                    >
                      <T>Inherit org default</T>
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    disabled={!settingsLoaded || savingSettings}
                    onClick={() => void handleSaveProjectReviewer()}
                  >
                    <ShieldCheckIcon aria-hidden className="size-3.5" />
                    <T>Save</T>
                  </Button>
                </>
              ) : null}
            </div>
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
                          <span className="font-mono text-xs text-muted-foreground">
                            #{review.number}
                          </span>
                          <span
                            className="truncate text-sm font-medium text-foreground"
                            dir={textDirection(review.title)}
                          >
                            {review.title}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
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
