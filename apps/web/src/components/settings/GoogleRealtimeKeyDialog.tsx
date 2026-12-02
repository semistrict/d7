import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { setGoogleRealtimeVoiceKey } from "@t3tools/client-runtime/voice-input";
import { CloudSpeechApiKey } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { T, useGT, Var } from "gt-react";

import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import type { EnvironmentPresentation } from "../../state/environments";
import { usePreparedConnection } from "../../state/session";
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
import { Label } from "../ui/label";
import { toastManager } from "../ui/toast";
import { SecretInput } from "./SecretInput";

const isApiKey = Schema.is(CloudSpeechApiKey);

export function GoogleRealtimeKeyDialog({
  environment,
  close,
}: {
  readonly environment: EnvironmentPresentation;
  readonly close: () => void;
}) {
  const gt = useGT();
  const preparedOption = usePreparedConnection(environment.environmentId);
  const prepared = Option.getOrNull(preparedOption);
  const hasExistingKey = Boolean(
    environment.serverConfig?.settings?.realtimeVoiceCredentials?.google,
  );
  const [keyValue, setKeyValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const saveKey = async () => {
    const trimmed = keyValue.trim();
    if (!trimmed || !isApiKey(trimmed)) {
      setError(gt("Enter a valid Google AI Studio API key (starts with AIza)."));
      return;
    }
    if (!prepared) {
      setError(gt("Reconnect to this environment before saving the key."));
      return;
    }
    setBusy(true);
    setError(null);
    const saved = await runEnvironmentSpeech(setGoogleRealtimeVoiceKey(prepared, trimmed)).then(
      () => ({ ok: true as const }),
      (cause: unknown) => ({
        ok: false as const,
        message: thrownErrorMessage(cause) ?? gt("Could not save the Google AI API key."),
      }),
    );
    setBusy(false);
    if (!saved.ok) {
      setError(saved.message);
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("Google AI API key saved"),
      description: gt("Orb is ready to use with Gemini on {label}.", {
        label: environment.label,
      }),
    });
    close();
  };

  const clearKey = async () => {
    if (!prepared) return;
    setBusy(true);
    setError(null);
    const cleared = await runEnvironmentSpeech(setGoogleRealtimeVoiceKey(prepared, null)).then(
      () => ({ ok: true as const }),
      (cause: unknown) => ({
        ok: false as const,
        message: thrownErrorMessage(cause) ?? gt("Could not remove the Google AI API key."),
      }),
    );
    setBusy(false);
    if (!cleared.ok) {
      setError(cleared.message);
      return;
    }
    toastManager.add({
      type: "info",
      title: gt("Google AI API key removed"),
    });
    close();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && close()}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Google AI (Gemini) API key</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Stored securely on <Var>{environment.label}</Var>. Your server mints a short-lived
              single-use ephemeral token so the key never leaves your machine.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-2">
            <Label htmlFor="google-realtime-api-key">
              <T>Gemini API key</T>
            </Label>
            <SecretInput
              id="google-realtime-api-key"
              value={keyValue}
              onChange={(event) => {
                setKeyValue(event.target.value);
                setError(null);
              }}
              placeholder={
                hasExistingKey ? gt("Enter a new key to replace the saved key") : gt("AIza…")
              }
              autoFocus
            />
            <p className="text-xs text-muted-foreground">
              <T>Create a Gemini API key in Google AI Studio (aistudio.google.com/apikey).</T>
            </p>
            {error ? (
              <p className="text-xs text-destructive" role="alert">
                {error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {hasExistingKey ? (
            <Button type="button" variant="destructive-outline" disabled={busy} onClick={clearKey}>
              <T>Remove key</T>
            </Button>
          ) : null}
          <Button type="button" variant="ghost" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button type="button" disabled={busy || !keyValue.trim()} onClick={saveKey}>
            <T>Save key</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
