import { T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import {
  completeDockyardProviderOAuth,
  disconnectDockyardProvider,
  pollDockyardCodexDeviceLogin,
  refreshDockyardContextNow,
  saveDockyardProviderToken,
  startDockyardCodexDeviceLogin,
  startDockyardProviderOAuth,
  type DockyardProviderStatus,
} from "~/lib/dockyardApi";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export type DockyardAuthProviderDriver = "claudeAgent" | "codex" | "antigravity";

interface StoredOAuthPending {
  readonly stateId: string;
  readonly authorizeUrl: string;
  readonly expiresAt: number;
}

interface StoredCodexDevicePending {
  readonly stateId: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly intervalSeconds: number;
  readonly expiresAt: number;
}

const PENDING_TTL_MS = 14 * 60 * 1000;

function readStoredJson<T extends { readonly expiresAt: number }>(key: string): T | null {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as T;
    if (!parsed || typeof parsed.expiresAt !== "number" || parsed.expiresAt <= Date.now()) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeStoredJson(key: string, value: unknown | null): void {
  try {
    if (value === null) {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // ignore storage errors
  }
}

export function DockyardProviderConnectPanel({
  driver,
  connectedProvider,
  onChanged,
}: {
  readonly driver: DockyardAuthProviderDriver;
  readonly connectedProvider: DockyardProviderStatus | null;
  readonly onChanged?: () => void;
}) {
  const gt = useGT();
  const oauthStorageKey = `dockyard:oauth-pending:${driver}`;
  const codexStorageKey = "dockyard:codex-device-pending";

  const [pendingAction, setPendingAction] = useState<
    "oauth-start" | "oauth-complete" | "save-token" | "disconnect" | null
  >(null);
  const busy = pendingAction !== null;
  const [formError, setFormError] = useState<string | null>(null);
  const [oauthPending, setOauthPending] = useState<StoredOAuthPending | null>(() =>
    driver === "codex" ? null : readStoredJson<StoredOAuthPending>(oauthStorageKey),
  );
  const [oauthCodeInput, setOauthCodeInput] = useState("");
  const [codexDevicePending, setCodexDevicePending] = useState<StoredCodexDevicePending | null>(
    () => (driver === "codex" ? readStoredJson<StoredCodexDevicePending>(codexStorageKey) : null),
  );
  const [copiedCode, setCopiedCode] = useState(false);
  const [providerTokenInput, setProviderTokenInput] = useState("");

  const updateOauthPending = (next: StoredOAuthPending | null) => {
    setOauthPending(next);
    writeStoredJson(oauthStorageKey, next);
  };

  const updateCodexDevicePending = (next: StoredCodexDevicePending | null) => {
    setCodexDevicePending(next);
    writeStoredJson(codexStorageKey, next);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls OpenAI Codex device authorization until approved or unmounted
  useEffect(() => {
    if (!codexDevicePending || driver !== "codex") return;
    let cancelled = false;
    const stateId = codexDevicePending.stateId;
    const intervalMs = Math.max(3, codexDevicePending.intervalSeconds) * 1000;
    const timer = window.setInterval(() => {
      void pollDockyardCodexDeviceLogin(stateId).then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          setFormError(res.error);
          return;
        }
        if (res.data.status === "connected") {
          setCodexDevicePending(null);
          writeStoredJson(codexStorageKey, null);
          void refreshDockyardContextNow();
          onChanged?.();
          toastManager.add({
            type: "success",
            title: gt("Connected {provider}", { provider: "Codex" }),
          });
        } else if (res.data.status === "expired") {
          setCodexDevicePending(null);
          writeStoredJson(codexStorageKey, null);
          setFormError(gt("ChatGPT device code expired. Please try again."));
        }
      });
    }, intervalMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [codexDevicePending, codexStorageKey, driver, gt, onChanged]);

  const providerLabel =
    driver === "codex" ? "Codex" : driver === "antigravity" ? "Antigravity" : "Claude Code";

  const handleStartOAuth = async () => {
    setPendingAction("oauth-start");
    setFormError(null);
    if (driver === "codex") {
      const res = await startDockyardCodexDeviceLogin();
      setPendingAction(null);
      if (!res.ok) {
        setFormError(res.error);
        return;
      }
      updateCodexDevicePending({
        ...res.data,
        expiresAt: Date.now() + PENDING_TTL_MS,
      });
      return;
    }
    const res = await startDockyardProviderOAuth(driver);
    setPendingAction(null);
    if (!res.ok) {
      setFormError(res.error);
      return;
    }
    updateOauthPending({
      stateId: res.data.stateId,
      authorizeUrl: res.data.authorizeUrl,
      expiresAt: Date.now() + PENDING_TTL_MS,
    });
    setOauthCodeInput("");
    window.open(res.data.authorizeUrl, "_blank", "noopener,noreferrer");
  };

  const handleCompleteOAuth = async () => {
    if (!oauthPending || !oauthCodeInput.trim()) return;
    setPendingAction("oauth-complete");
    setFormError(null);
    const res = await completeDockyardProviderOAuth(driver, {
      stateId: oauthPending.stateId,
      code: oauthCodeInput.trim(),
    });
    setPendingAction(null);
    if (!res.ok) {
      setFormError(res.error);
      return;
    }
    updateOauthPending(null);
    setOauthCodeInput("");
    await refreshDockyardContextNow();
    onChanged?.();
    toastManager.add({
      type: "success",
      title: gt("Connected {provider}", { provider: providerLabel }),
    });
  };

  const handleSaveToken = async () => {
    if (!providerTokenInput.trim()) return;
    setPendingAction("save-token");
    setFormError(null);
    const res = await saveDockyardProviderToken(driver, {
      token: providerTokenInput.trim(),
    });
    setPendingAction(null);
    if (!res.ok) {
      setFormError(res.error);
      return;
    }
    setProviderTokenInput("");
    await refreshDockyardContextNow();
    onChanged?.();
    toastManager.add({
      type: "success",
      title: gt("Saved {provider} credential", { provider: providerLabel }),
    });
  };

  const handleDisconnect = async () => {
    setPendingAction("disconnect");
    setFormError(null);
    const res = await disconnectDockyardProvider(driver);
    setPendingAction(null);
    if (!res.ok) {
      setFormError(res.error);
      return;
    }
    await refreshDockyardContextNow();
    onChanged?.();
    toastManager.add({
      type: "success",
      title: gt("Disconnected {provider}", { provider: providerLabel }),
    });
  };

  const handleCopyDeviceCode = () => {
    if (!codexDevicePending) return;
    void navigator.clipboard.writeText(codexDevicePending.userCode).then(() => {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    });
  };

  return (
    <div className="flex flex-col gap-3">
      {connectedProvider?.connected ? (
        <div className="flex items-center justify-between gap-2 rounded-sm border border-border bg-muted/30 px-3 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <Badge variant="success" size="sm">
              <T>Connected</T>
            </Badge>
            <span className="truncate text-foreground">
              {connectedProvider.accountLabel ||
                connectedProvider.authType ||
                connectedProvider.driver}
            </span>
          </div>
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            aria-busy={pendingAction === "disconnect"}
            onClick={() => void handleDisconnect()}
          >
            {pendingAction === "disconnect" ? <Spinner /> : <Trash2Icon />}
            <T>Disconnect</T>
          </Button>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          aria-busy={pendingAction === "oauth-start"}
          onClick={() => void handleStartOAuth()}
        >
          {pendingAction === "oauth-start" ? <Spinner /> : <ExternalLinkIcon />}
          {driver === "codex"
            ? gt("Sign in with ChatGPT (OAuth)")
            : driver === "antigravity"
              ? gt("Sign in with Google (OAuth)")
              : gt("Sign in with Claude (OAuth)")}
        </Button>

        {driver === "codex" && codexDevicePending ? (
          <div className="flex flex-col gap-2.5 rounded-sm border border-primary/40 bg-muted/40 p-3 text-xs">
            <p className="text-muted-foreground">
              <T>1. Copy this code, then open ChatGPT verification to approve:</T>
            </p>
            <div className="flex items-center justify-between gap-2 rounded-sm border border-border bg-background px-3 py-2">
              <code className="font-mono text-base font-bold tracking-widest text-foreground">
                {codexDevicePending.userCode}
              </code>
              <Button size="xs" variant="outline" onClick={handleCopyDeviceCode}>
                {copiedCode ? <CheckIcon /> : <CopyIcon />}
                {copiedCode ? gt("Copied") : gt("Copy", { $context: "verb, copy device code" })}
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="xs"
                onClick={() => {
                  void navigator.clipboard.writeText(codexDevicePending.userCode).catch(() => {});
                  window.open(codexDevicePending.verificationUri, "_blank", "noopener,noreferrer");
                }}
              >
                <ExternalLinkIcon />
                <T>Open ChatGPT Verification</T>
              </Button>
              <Button size="xs" variant="ghost" onClick={() => updateCodexDevicePending(null)}>
                <T>Cancel</T>
              </Button>
            </div>
            <p className="text-muted-foreground">
              <T>
                Waiting for authorization at{" "}
                <a
                  href={codexDevicePending.verificationUri}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="underline"
                >
                  <Var>{codexDevicePending.verificationUri}</Var>
                </a>
                …
              </T>
            </p>
          </div>
        ) : null}

        {(driver === "claudeAgent" || driver === "antigravity") && oauthPending ? (
          <div className="flex flex-col gap-2.5 rounded-sm border border-primary/40 bg-muted/40 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-muted-foreground">
                {driver === "antigravity" ? (
                  <T>1. Authorize with Google, then paste the code below:</T>
                ) : (
                  <T>1. Authorize on Claude, then paste the code below:</T>
                )}
              </p>
              <div className="flex items-center gap-1.5">
                <a
                  href={oauthPending.authorizeUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 font-medium text-primary underline"
                >
                  <ExternalLinkIcon className="size-3" />
                  <T>Open sign-in</T>
                </a>
                <Button size="xs" variant="ghost" onClick={() => updateOauthPending(null)}>
                  <T>Cancel</T>
                </Button>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Input
                autoFocus
                aria-label={gt("OAuth authorization code")}
                placeholder={gt("Paste callback URL or code")}
                value={oauthCodeInput}
                onChange={(event) => setOauthCodeInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleCompleteOAuth();
                }}
              />
              <Button
                size="sm"
                disabled={busy || oauthCodeInput.trim().length === 0}
                aria-busy={pendingAction === "oauth-complete"}
                onClick={() => void handleCompleteOAuth()}
              >
                {pendingAction === "oauth-complete" ? <Spinner /> : null}
                <T>Verify</T>
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <p className="text-xs text-muted-foreground">
          {driver === "codex"
            ? gt("Or paste an OpenAI API key:")
            : driver === "antigravity"
              ? gt("Or paste a Gemini API key:")
              : gt("Or paste an Anthropic API key or Claude OAuth token:")}
        </p>
        <div className="flex items-center gap-2">
          <Input
            type="password"
            aria-label={gt("Provider API key or token")}
            placeholder={
              driver === "codex"
                ? "sk-..."
                : driver === "antigravity"
                  ? gt("AIza...")
                  : "sk-ant-..."
            }
            value={providerTokenInput}
            onChange={(event) => setProviderTokenInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void handleSaveToken();
            }}
          />
          <Button
            size="sm"
            disabled={busy || providerTokenInput.trim().length === 0}
            aria-busy={pendingAction === "save-token"}
            onClick={() => void handleSaveToken()}
          >
            {pendingAction === "save-token" ? <Spinner /> : null}
            <T>Save</T>
          </Button>
        </div>
      </div>

      {formError ? (
        <p role="alert" className="text-xs text-destructive">
          {formError}
        </p>
      ) : null}
    </div>
  );
}
