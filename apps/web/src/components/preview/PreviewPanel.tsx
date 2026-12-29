import { useGT } from "gt-react";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { SendPreviewAnnotation } from "./PreviewAnnotationButton";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { useThreadPreviewState } from "~/previewStateStore";
import { useEnvironmentScope } from "~/state/session";

import { EmbeddedPreviewView } from "./EmbeddedPreviewView";
import { PreviewPanelShell, type PreviewPanelMode } from "./PreviewPanelShell";
import { PreviewView } from "./PreviewView";

interface Props {
  mode: PreviewPanelMode;
  threadRef: ScopedThreadRef;
  tabId?: string | null;
  configuredUrls?: ReadonlyArray<string> | undefined;
  visible: boolean;
  onSendAnnotation?: SendPreviewAnnotation;
}

export function PreviewPanel({
  mode,
  threadRef,
  tabId,
  configuredUrls,
  visible,
  onSendAnnotation,
}: Props) {
  const available = usePreviewAvailable(threadRef.environmentId);
  const gt = useGT();
  const canOperatePreview = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const previewState = useThreadPreviewState(threadRef);
  const resolvedTabId = tabId ?? previewState.activeTabId;
  const snapshot = resolvedTabId ? (previewState.sessions[resolvedTabId] ?? null) : null;
  if (!canOperatePreview || !available) {
    return (
      <PreviewPanelShell mode={mode}>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="max-w-sm text-sm text-muted-foreground">
            {canOperatePreview
              ? gt`Preview is only available in the D7 desktop app.`
              : gt`Pair this client again with preview access to control browser previews.`}
          </p>
        </div>
      </PreviewPanelShell>
    );
  }

  return (
    <PreviewPanelShell mode={mode}>
      {snapshot?.presentation === "embedded" ? (
        <EmbeddedPreviewView
          threadRef={threadRef}
          {...(tabId !== undefined ? { tabId } : {})}
          visible={visible}
        />
      ) : (
        <PreviewView
          threadRef={threadRef}
          {...(tabId !== undefined ? { tabId } : {})}
          configuredUrls={configuredUrls}
          visible={visible}
          {...(onSendAnnotation ? { onSendAnnotation } : {})}
        />
      )}
    </PreviewPanelShell>
  );
}
