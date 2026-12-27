import { useAtomValue } from "@effect/atom-react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  DesktopPreviewAnnotationVoiceConfig,
  PreviewAnnotationPayload,
} from "@t3tools/contracts/ipc";
import { useGT } from "gt-react";
import { MousePointerClick } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type ComposerImageAttachment, useComposerDraftStore } from "~/composerDraftStore";
import { effectiveShortcutsForCommand, shortcutLabelForCommand } from "~/keybindings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { capturePreviewAnnotationScreenshot } from "~/lib/previewAnnotation";
import { cn, randomUUID } from "~/lib/utils";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";

import { readComposerImageBytes } from "../chat/composerAttachmentFiles";
import { PreviewAnnotationSpeech } from "./PreviewAnnotationSpeech";
import { subscribePreviewAction } from "./previewActionBus";
import { previewBridge } from "./previewBridge";

export type SendPreviewAnnotation = (
  annotation: PreviewAnnotationPayload,
  image: ComposerImageAttachment | null,
) => void;

export function focusPreviewWebview(runtimeTabId: string) {
  document
    .querySelector<HTMLElement>(`[data-preview-viewport="${CSS.escape(runtimeTabId)}"] webview`)
    ?.focus();
}

export function PreviewAnnotationButton({
  threadRef,
  runtimeTabId,
  onSendAnnotation,
  visible,
  unreachable,
  floating,
}: {
  threadRef: ScopedThreadRef;
  runtimeTabId: string;
  onSendAnnotation: SendPreviewAnnotation | undefined;
  visible: boolean;
  unreachable: boolean;
  floating?: boolean;
}) {
  const gt = useGT();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcut =
    previewBridge?.supportsAnnotationShortcut &&
    shortcutLabelForCommand(keybindings, "preview.annotate", {
      context: { previewFocus: true, isDesktop: true },
    });
  const pickDisabledReason = unreachable
    ? gt`Page didn't load. Pick is unavailable until the page renders`
    : undefined;
  const canSendAnnotation =
    useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) &&
    Boolean(onSendAnnotation);
  const pickActiveRef = useRef<{ cancelled: boolean } | null>(null);
  const [annotationVoice, setAnnotationVoice] =
    useState<DesktopPreviewAnnotationVoiceConfig | null>(null);
  const pickActive = annotationVoice !== null;
  const addPreviewAnnotation = useComposerDraftStore((store) => store.addPreviewAnnotation);
  const addImage = useComposerDraftStore((store) => store.addImage);
  const handlePickElement = () => {
    if (!previewBridge) return;
    if (pickActiveRef.current) {
      pickActiveRef.current.cancelled = true;
      void previewBridge.cancelPickElement(runtimeTabId).catch(() => undefined);
      return;
    }
    // Capture app focus before main moves it into guest webContents.
    const previouslyFocused =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    const pickRequest = { cancelled: false };
    let submitted = false;
    pickActiveRef.current = pickRequest;
    // The guest learns only the dictation chords, never the whole keybinding config.
    const voice: DesktopPreviewAnnotationVoiceConfig = {
      sessionId: randomUUID(),
      shortcuts: effectiveShortcutsForCommand(keybindings, "composer.dictation", {
        context: { previewFocus: true, previewOpen: true, editableFocus: true },
      }),
    };
    setAnnotationVoice(voice);
    const finishPick = () => {
      const isCurrentPick = pickActiveRef.current === pickRequest;
      if (isCurrentPick) {
        pickActiveRef.current = null;
        setAnnotationVoice(null);
      }
      if (
        (isCurrentPick || submitted) &&
        previouslyFocused &&
        previouslyFocused.isConnected &&
        typeof previouslyFocused.focus === "function"
      ) {
        try {
          previouslyFocused.focus({ preventScroll: true });
        } catch {}
      }
    };
    const bridge = previewBridge;
    void settlePromise(async () => {
      await bridge.setAnnotationSendEnabled(
        runtimeTabId,
        Boolean(onSendAnnotation) &&
          readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
      );
      if (pickRequest.cancelled) return;
      // Main's WebContents.focus() cannot move the embedder's DOM focus into a guest, so key
      // presses would stay in the app; only focusing the <webview> element hands them to the page.
      focusPreviewWebview(runtimeTabId);
      const result = await bridge.pickElement(runtimeTabId, voice);
      if (!result || pickRequest.cancelled) return;
      // The accepted pick must survive further clicks, tab changes, and unmount; stop cancellation here.
      if (pickActiveRef.current === pickRequest) {
        pickActiveRef.current = null;
        setAnnotationVoice(null);
        submitted = true;
      }
      const { annotation: picked, submission, screenshotFailed = false } = result;
      // Send annotations even if the optional crop fails or stalls; drop failed screenshots so prompts cannot
      // claim an attachment.
      const capture = capturePreviewAnnotationScreenshot(picked);
      const cropDropped = screenshotFailed || capture.status === "failed";
      const annotation = capture.status === "failed" ? { ...picked, screenshot: null } : picked;
      if (capture.status === "captured") await readComposerImageBytes(capture.file);
      addPreviewAnnotation(threadRef, annotation);
      if (cropDropped) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not capture the picked element`,
            description: gt`The annotation was kept without the screenshot.`,
          }),
        );
      }
      const screenshotFile = capture.status === "captured" ? capture.file : null;
      const image =
        screenshotFile && annotation.screenshot
          ? ({
              type: "image",
              id: annotation.id,
              name: screenshotFile.name,
              mimeType: screenshotFile.type,
              sizeBytes: screenshotFile.size,
              previewUrl: annotation.screenshot.dataUrl,
              file: screenshotFile,
            } satisfies ComposerImageAttachment)
          : null;
      if (image) {
        addImage(threadRef, image);
      }
      if (
        submission === "send" &&
        readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
      ) {
        onSendAnnotation?.(annotation, image);
      }
    }).then(finishPick);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the preview bridge whether an element pick may send annotations
  useEffect(() => {
    if (!pickActive || !previewBridge) return;
    void previewBridge
      .setAnnotationSendEnabled(runtimeTabId, canSendAnnotation)
      .catch(() => undefined);
  }, [canSendAnnotation, pickActive, runtimeTabId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels an in-progress element pick on the preview bridge when the tab changes or on unmount
  useEffect(() => {
    return () => {
      if (!pickActiveRef.current) return;
      pickActiveRef.current.cancelled = true;
      pickActiveRef.current = null;
      if (previewBridge) {
        void previewBridge.cancelPickElement(runtimeTabId).catch(() => undefined);
      }
      setAnnotationVoice(null);
    };
  }, [runtimeTabId]);

  const view = useOwnerWindow();
  const toggle = useEffectEvent(() => {
    if (!unreachable) handlePickElement();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- route guest keyboard events only to the focused webview, and panel commands to the visible panel
  useEffect(() => {
    if (!visible) return;
    const offPanel = floating
      ? undefined
      : subscribePreviewAction((action) => {
          if (action === "annotate") toggle();
        }, view);
    const offGuest = window.desktopBridge?.onMenuAction((action) => {
      if (action !== "preview.annotate") return;
      const viewport = document.activeElement?.closest<HTMLElement>("[data-preview-viewport]");
      if (viewport?.dataset.previewViewport === runtimeTabId) toggle();
    });
    return () => {
      offPanel?.();
      offGuest?.();
    };
  }, [visible, floating, runtimeTabId, view]);
  return (
    <>
      {annotationVoice ? (
        <PreviewAnnotationSpeech
          key={annotationVoice.sessionId}
          threadRef={threadRef}
          tabId={runtimeTabId}
          config={annotationVoice}
          keybindings={keybindings}
        />
      ) : null}
      <SharedTooltipTrigger
        render={
          <Button
            variant={pickActive ? "secondary" : "ghost"}
            size="icon-xs"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={unreachable ? undefined : handlePickElement}
            aria-disabled={unreachable || undefined}
            aria-description={pickDisabledReason}
            aria-label={pickActive ? gt`Cancel annotation` : gt`Annotate preview`}
            aria-pressed={pickActive ? "true" : "false"}
            type="button"
          />
        }
        label={
          pickDisabledReason ? (
            pickDisabledReason
          ) : pickActive ? (
            gt`Cancel annotation (Esc)`
          ) : (
            <>
              {gt`Annotate elements, regions, and drawings`}
              {shortcut ? ` (${shortcut})` : null}
            </>
          )
        }
      >
        <MousePointerClick className={cn(pickActive && "text-primary")} />
      </SharedTooltipTrigger>
    </>
  );
}
