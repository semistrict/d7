import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import { readCapturedBrowserAudio } from "@t3tools/client-runtime/voice-input/browser";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { SelectableAudioModel } from "@t3tools/shared/speech";
import { getMessages, msg } from "gt-react-native";

import {
  createGeneratedComposerAttachment,
  isComposerFileValidationError,
  removePersistedComposerAttachmentFile,
} from "../../lib/composerImages";
import { startComposerDraftOperation } from "../../state/composerDraftOperations";
import { appendComposerDraftAttachments } from "../../state/use-composer-drafts";

export async function attachVoiceRecording(input: {
  readonly draftKey: string;
  readonly uri: string;
  readonly driver: string | undefined;
  readonly selectableModels: readonly SelectableAudioModel[];
  readonly capabilities: object | undefined;
  readonly durationMillis: number | undefined;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
  readonly readExistingCount: () => number | null;
}) {
  const captured = readCapturedBrowserAudio(input.uri);
  if (!captured) {
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
    });
  }
  return attachCapturedWav({
    draftKey: input.draftKey,
    wav: captured.wav,
    signal: input.signal,
    maxBytes: input.maxBytes,
    readExistingCount: input.readExistingCount,
  });
}

export async function attachCapturedWav(input: {
  readonly draftKey: string;
  readonly wav: Uint8Array<ArrayBuffer>;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
  readonly readExistingCount: () => number | null;
}) {
  const operation = startComposerDraftOperation(input.draftKey);
  const cancelled = () => input.signal.aborted || operation.signal.aborted;
  try {
    const maxBytes = clampFileAttachmentUploadBytes(input.maxBytes);
    if (input.wav.byteLength > maxBytes) {
      const m = await getMessages();
      throw new VoiceTranscriptionError({
        code: "unavailable",
        message: fileAttachmentTooLargeMessage(m(msg("Audio")), maxBytes, m),
      });
    }
    const attachment = await createGeneratedComposerAttachment({
      contents: input.wav,
      name: `recording-${Date.now()}.wav`,
      mimeType: "audio/wav",
      maxBytes,
    });
    if (cancelled()) {
      await removePersistedComposerAttachmentFile(attachment.fileUri);
      return "cancelled" as const;
    }
    const existingCount = input.readExistingCount();
    if (cancelled() || existingCount === null) {
      await removePersistedComposerAttachmentFile(attachment.fileUri);
      return "cancelled" as const;
    }
    const rejected = appendComposerDraftAttachments(input.draftKey, [attachment], {
      maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - existingCount,
      addition: operation.addition,
    });
    if (rejected) {
      await removePersistedComposerAttachmentFile(attachment.fileUri);
      throw new VoiceTranscriptionError({
        code: "transcription-failed",
        ...translatableMessage(
          msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`,
        ),
      });
    }
  } catch (error) {
    if (isComposerFileValidationError(error)) {
      throw new VoiceTranscriptionError({ code: "transcription-failed", message: error.message });
    }
    throw error;
  } finally {
    operation.finish();
  }
}
