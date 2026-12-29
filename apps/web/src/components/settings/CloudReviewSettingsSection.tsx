import {
  DEFAULT_CLOUD_REVIEWER,
  type CloudReviewOptionValue,
} from "@t3tools/contracts/cloudReviews";
import { T, useGT } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useDockyardContext } from "../cloud/DockyardOrgSwitcher";
import {
  getCloudReviewSettings,
  updateCloudReviewSettings,
} from "../cloud/multiplayer/multiplayerApi";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function CloudReviewSettingsSection({ id }: { readonly id?: string }) {
  const gt = useGT();
  const context = useDockyardContext();
  const [providerInstanceId, setProviderInstanceId] = useState(
    DEFAULT_CLOUD_REVIEWER.providerInstanceId,
  );
  const [model, setModel] = useState(DEFAULT_CLOUD_REVIEWER.model);
  const [storedOptions, setStoredOptions] = useState<
    Readonly<Record<string, CloudReviewOptionValue>> | undefined
  >(undefined);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const activeOrgId = context?.activeOrg.orgId ?? null;
  const canManageOrg =
    Boolean(context?.activeOrg.isAdmin) ||
    context?.activeOrg.role.toLowerCase() === "admin" ||
    context?.activeOrg.role.toLowerCase() === "owner";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches organization default reviewer setting from Dockyard 7 REST API when active org changes
  useEffect(() => {
    if (!activeOrgId) return;
    let cancelled = false;
    void getCloudReviewSettings().then((res) => {
      if (cancelled || !res.ok) return;
      setProviderInstanceId(res.data.defaultReviewer.providerInstanceId);
      setModel(res.data.defaultReviewer.model);
      setStoredOptions(res.data.defaultReviewer.options);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [activeOrgId]);

  if (!context) return null;

  async function handleSave() {
    const cleanProvider = providerInstanceId.trim();
    const cleanModel = model.trim();
    if (!cleanProvider || !cleanModel) {
      toastManager.add({
        type: "error",
        title: gt`Provider and model are required`,
      });
      return;
    }
    setSaving(true);
    const res = await updateCloudReviewSettings({
      providerInstanceId: cleanProvider,
      model: cleanModel,
      ...(storedOptions && Object.keys(storedOptions).length > 0 ? { options: storedOptions } : {}),
    });
    setSaving(false);
    if (res.ok) {
      setProviderInstanceId(res.data.defaultReviewer.providerInstanceId);
      setModel(res.data.defaultReviewer.model);
      setStoredOptions(res.data.defaultReviewer.options);
      toastManager.add({
        type: "success",
        title: gt`Saved default reviewer`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not save default reviewer`,
        description: res.error,
      });
    }
  }

  async function handleReset() {
    setSaving(true);
    const res = await updateCloudReviewSettings(null);
    setSaving(false);
    if (res.ok) {
      setProviderInstanceId(res.data.defaultReviewer.providerInstanceId);
      setModel(res.data.defaultReviewer.model);
      setStoredOptions(res.data.defaultReviewer.options);
      toastManager.add({
        type: "success",
        title: gt`Reset default reviewer`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not reset default reviewer`,
        description: res.error,
      });
    }
  }

  return (
    <SettingsSection id={id} title={gt`Cloud reviews`}>
      <SettingsRow
        title={gt`Default reviewer`}
        description={gt`Provider instance and model recommended by d7_review_request across ${{ org: context.activeOrg.name }}.`}
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <div className="w-36">
              <Input
                size="sm"
                dir="ltr"
                aria-label={gt`Default reviewer provider`}
                placeholder={DEFAULT_CLOUD_REVIEWER.providerInstanceId}
                value={providerInstanceId}
                disabled={!loaded || saving || !canManageOrg}
                onChange={(event) => setProviderInstanceId(event.target.value)}
              />
            </div>
            <div className="w-44">
              <Input
                size="sm"
                dir="ltr"
                aria-label={gt`Default reviewer model`}
                placeholder={DEFAULT_CLOUD_REVIEWER.model}
                value={model}
                disabled={!loaded || saving || !canManageOrg}
                onChange={(event) => setModel(event.target.value)}
              />
            </div>
            {canManageOrg ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!loaded || saving}
                  onClick={() => void handleReset()}
                >
                  <T>Reset</T>
                </Button>
                <Button size="sm" disabled={!loaded || saving} onClick={() => void handleSave()}>
                  <ShieldCheckIcon aria-hidden className="size-3.5" />
                  <T>Save</T>
                </Button>
              </>
            ) : null}
          </div>
        }
      />
    </SettingsSection>
  );
}
