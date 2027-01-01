import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { T, Var, useGT } from "gt-react";
import { disambiguateEnvironmentLabels } from "@t3tools/client-runtime/connection";
import { AuthRelayWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DockyardLinkState } from "@t3tools/contracts/environmentHttp";
import { useRelativeTimeState } from "~/hooks/useRelativeTimeState";
import { getFormattingLocale } from "~/i18n/runtime";
import { isElectron } from "~/env";
import { isLoopbackHostname } from "~/environments/primary/target";
import { usePrimaryEnvironment } from "~/state/environments";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogPanel,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/dialog";
import { dockyardRelay, isDockyardCloud } from "~/cloud/publicConfig";
import { dockyardLink } from "~/cloud/dockyardLink";
import {
  clearDockyardContext,
  DOCKYARD_ORIGIN,
  refreshDockyardContextNow,
} from "~/lib/dockyardApi";
import { rekernel } from "~/rekernel/bridge";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentCanConfigureRelay, useEnvironmentScope } from "~/state/session";
import { ensureLocalApi } from "~/localApi";
import { requestConfirmDialog } from "~/confirmDialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Machine = {
  id: string;
  environmentId?: string;
  label?: string;
  online: boolean;
  linkedAt: string;
  lastSeenAt?: string | null;
};
type Approval = { label: string; code: string };
async function request<T>(query = "", body = ""): Promise<T> {
  const account = dockyardRelay()?.accountId;
  if (!account) throw new Error("D7 session unavailable");
  const response = await fetch("/api/dockyard/machines" + query, {
    method: "POST",
    headers: { "X-D7-Account": account },
    redirect: "error",
    body,
  });
  if (!response.ok) {
    let serverError: string | undefined;
    try {
      const parsed = (await response.json()) as { readonly error?: unknown };
      if (typeof parsed?.error === "string" && parsed.error.trim().length > 0) {
        serverError = parsed.error.trim();
      }
    } catch {
      // Non-JSON error response; fall back to status text.
    }
    throw new Error(serverError || response.statusText || `Request failed (${response.status})`);
  }
  return response.json();
}
async function unlink(id: string) {
  await request("?action=unlink&id=" + encodeURIComponent(id));
  window.location.reload();
}

/** Unlinks offline Dockyard 7 machine(s) backing `environmentId`. Never unlinks an online host. */
export async function unlinkDockyardEnvironment(environmentId: EnvironmentId): Promise<boolean> {
  const rows = await request<Machine[]>();
  const offlineMatches = rows.filter((row) => row.environmentId === environmentId && !row.online);
  if (offlineMatches.length === 0) return false;
  for (const target of offlineMatches) {
    await request("?action=unlink&id=" + encodeURIComponent(target.id));
  }
  return true;
}
function Unlink({ label, onUnlink }: { label: string; onUnlink: () => Promise<void> }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const confirm = async () => {
    if (
      !(await requestConfirmDialog(
        gt`Unlink ${{ label }} and delete its history from D7? Local data will stay on the machine.`,
        { variant: "destructive" },
      ))
    )
      return;
    setBusy(true);
    await onUnlink().catch(() => setFailed(true));
    setBusy(false);
  };
  return (
    <Button variant="outline" disabled={busy} onClick={() => void confirm()}>
      {failed ? gt`Try again` : gt`Unlink`}
    </Button>
  );
}
function DockyardMachineRow({
  machine,
  label,
  locale,
}: {
  readonly machine: Machine;
  readonly label: string;
  readonly locale: string | undefined;
}) {
  const gt = useGT();
  const isPending = !machine.label;
  const showLastSeen = !isPending && !machine.online;
  const lastSeenAt = showLastSeen ? (machine.lastSeenAt ?? null) : null;
  const lastSeenRelative = useRelativeTimeState(lastSeenAt);
  const lastSeenExact =
    lastSeenAt && !Number.isNaN(Date.parse(lastSeenAt))
      ? new Date(lastSeenAt).toLocaleString(locale, {
          year: "numeric",
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : null;
  const status = isPending ? gt`Pending` : machine.online ? gt`Online` : gt`Offline`;
  const linkedDate = Number.isNaN(Date.parse(machine.linkedAt))
    ? null
    : new Date(machine.linkedAt).toLocaleDateString(locale, {
        year: "numeric",
        month: "short",
        day: "numeric",
      });

  const lastSeenTime =
    lastSeenRelative.status === "relative" && lastSeenAt && lastSeenExact ? (
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={<time dateTime={lastSeenAt} className="tabular-nums" />}
        >
          {lastSeenRelative.label}
        </TooltipTrigger>
        <TooltipPopup side="top">{lastSeenExact}</TooltipPopup>
      </Tooltip>
    ) : null;

  const description = (() => {
    if (lastSeenTime) {
      return linkedDate ? (
        <T context="the second variable is a relative time phrase such as '5m ago' or 'just now'">
          <Var>{status}</Var> · Last seen <Var>{lastSeenTime}</Var> · Linked <Var>{linkedDate}</Var>
        </T>
      ) : (
        <T context="the second variable is a relative time phrase such as '5m ago' or 'just now'">
          <Var>{status}</Var> · Last seen <Var>{lastSeenTime}</Var>
        </T>
      );
    }
    if (showLastSeen && machine.lastSeenAt === null) {
      return linkedDate
        ? gt`${{ status }} · Last seen unknown · Linked ${{ date: linkedDate }}`
        : gt`${{ status }} · Last seen unknown`;
    }
    return linkedDate ? gt`${{ status }} · Linked ${{ date: linkedDate }}` : status;
  })();

  return (
    <SettingsRow title={label} description={description}>
      <Unlink label={label} onUnlink={() => unlink(machine.id)} />
    </SettingsRow>
  );
}

export function DockyardMachines() {
  const gt = useGT();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [approval, setApproval] = useState<Approval>();
  const [failed, setFailed] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [token] = useState(() => new URLSearchParams(location.search).get("d7Link"));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh the directory and inspect a pending handoff from a local server.
  useEffect(() => {
    const load = () => void request<Machine[]>().then(setMachines, () => setFailed(true));
    load();
    if (token)
      void request<Approval>("?action=inspect", token).then(setApproval, () => setFailed(true));
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [token]);
  const pending = machines.some((machine) => !machine.online);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The host registers its environment after the account approves it.
  useEffect(() => {
    if (!pending) return;
    const deadline = Date.now() + 60_000;
    const timer = window.setInterval(() => {
      if (Date.now() >= deadline) {
        window.clearInterval(timer);
        return;
      }
      void request<Machine[]>().then(
        (rows) => {
          if (
            rows.some(
              (row) => row.online && machines.some((old) => old.id === row.id && !old.online),
            )
          )
            location.reload();
        },
        () => setFailed(true),
      );
    }, 2000);
    return () => window.clearInterval(timer);
  }, [pending, machines]);
  const finish = () => location.replace("/settings/connections");
  const approve = async () => {
    if (!token) return;
    setBusy(true);
    setErrorMessage(null);
    const result = await request("?action=approve", token).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({
        ok: false as const,
        message: error instanceof Error && error.message.trim() ? error.message.trim() : null,
      }),
    );
    if (result.ok) {
      finish();
      return;
    }
    setFailed(true);
    setErrorMessage(result.message ?? gt`Could not connect. Try again.`);
    setBusy(false);
  };
  return (
    <SettingsSection title="D7" id="d7-machines">
      {token && approval ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) finish();
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>{gt`Sign in to Dockyard 7`}</DialogTitle>
              <DialogDescription>{gt`Connect this computer to your Dockyard 7 account to sync threads, workstreams, and projects.`}</DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-3.5 py-3">
                  <span className="truncate text-sm font-medium text-foreground">
                    {approval.label}
                  </span>
                </div>
                {errorMessage ? (
                  <p
                    role="alert"
                    data-dockyard-approval-error="true"
                    className="text-xs text-destructive"
                  >
                    {errorMessage}
                  </p>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={finish}>{gt`Cancel`}</Button>
              <Button disabled={busy} onClick={() => void approve()}>
                {failed ? gt`Try again` : gt`Sign in`}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
      <SettingsRow
        title={gt`Environments`}
        description={
          failed
            ? gt`Could not connect. Try again.`
            : gt`Sign in with GitHub when you open D7 on a computer. Your threads and projects sync automatically.`
        }
      >
        <Button variant="outline" onClick={finish}>
          {failed ? gt`Try again` : gt`Refresh`}
        </Button>
      </SettingsRow>
      {(() => {
        const locale = getFormattingLocale();
        const envIdCounts = new Map<string, number>();
        for (const machine of machines) {
          if (machine.environmentId) {
            envIdCounts.set(
              machine.environmentId,
              (envIdCounts.get(machine.environmentId) ?? 0) + 1,
            );
          }
        }
        const keyFor = (machine: Machine) =>
          machine.environmentId && envIdCounts.get(machine.environmentId) === 1
            ? machine.environmentId
            : machine.id;
        const displayLabels = disambiguateEnvironmentLabels(
          machines.map((machine) => ({
            environmentId: keyFor(machine),
            label: machine.label ?? new Date(machine.linkedAt).toLocaleString(locale),
          })),
        );
        return machines.map((machine) => {
          const fallbackLabel = machine.label ?? new Date(machine.linkedAt).toLocaleString(locale);
          const label = displayLabels.get(keyFor(machine)) ?? fallbackLabel;
          return (
            <DockyardMachineRow key={machine.id} machine={machine} label={label} locale={locale} />
          );
        });
      })()}
    </SettingsSection>
  );
}

const localDockyardLinkStates = new Map<EnvironmentId, DockyardLinkState>();
const localDockyardLinkListeners = new Set<() => void>();

function subscribeLocalDockyardLinkState(listener: () => void) {
  localDockyardLinkListeners.add(listener);
  return () => {
    localDockyardLinkListeners.delete(listener);
  };
}

export function setLocalDockyardLinkState(
  environmentId: EnvironmentId,
  state: DockyardLinkState | undefined,
): void {
  const previous = localDockyardLinkStates.get(environmentId);
  if (previous === state) return;
  if (state === undefined) {
    localDockyardLinkStates.delete(environmentId);
  } else {
    localDockyardLinkStates.set(environmentId, state);
  }
  for (const listener of localDockyardLinkListeners) {
    listener();
  }
  if (state?.status === "linked") {
    const accountChanged =
      previous?.status === "linked" &&
      (previous.account?.userId !== state.account?.userId || previous.origin !== state.origin);
    if (previous?.status !== "linked" || accountChanged) {
      void refreshDockyardContextNow();
      if (!isDockyardCloud()) {
        void import("~/cloud/dockyardRelay").then(
          async ({ startDesktopDockyardRelay, stopDesktopDockyardRelay }) => {
            if (accountChanged) {
              // If cleanup fails, the previous owner marker stays in storage so
              // startDesktopDockyardRelay retries cleanup before activating the new account.
              await stopDesktopDockyardRelay().catch(() => undefined);
            }
            return startDesktopDockyardRelay();
          },
        );
      }
    }
  } else if (
    previous?.status === "linked" ||
    state?.status === "signedOut" ||
    state?.status === "idle" ||
    state?.status === "waiting"
  ) {
    clearDockyardContext();
    if (!isDockyardCloud()) {
      void import("~/cloud/dockyardRelay").then(
        ({ hasStoredDesktopDockyardRelayOwner, stopDesktopDockyardRelay }) => {
          if (previous?.status === "linked" || hasStoredDesktopDockyardRelayOwner()) {
            return stopDesktopDockyardRelay().catch(() => undefined);
          }
          return undefined;
        },
      );
    }
  }
}

export function useLocalDockyardLinkState(
  environmentId: EnvironmentId | null | undefined,
): DockyardLinkState | undefined {
  return useSyncExternalStore(
    subscribeLocalDockyardLinkState,
    () => (environmentId ? localDockyardLinkStates.get(environmentId) : undefined),
    () => undefined,
  );
}

/** The server runs in this page, on the Linux that `apps/d7mini` boots. */
const serverRunsInPage = rekernel !== undefined;

/** The server that served this page is on this computer, so it can finish a sign-in by redirect. */
const servedFromThisComputer = () =>
  !isElectron && !serverRunsInPage && isLoopbackHostname(location.hostname);

/** Asks whoever may manage this app's server to sign in. The dialog stays until they have. */
export function DockyardSignIn() {
  const primary = usePrimaryEnvironment();
  if (!primary || isDockyardCloud()) return null;
  return (
    <LocalDockyardLink key={primary.environmentId} environmentId={primary.environmentId} startup />
  );
}

function openSignIn(token: string, cloudOrigin?: string) {
  return ensureLocalApi().shell.openExternal(
    `${(cloudOrigin ?? DOCKYARD_ORIGIN).replace(/\/+$/g, "")}/settings/connections?d7Link=${encodeURIComponent(token)}`,
  );
}

export function LocalDockyardLink({
  environmentId,
  startup = false,
}: {
  environmentId: EnvironmentId;
  startup?: boolean;
}) {
  const gt = useGT();
  const configure = useEnvironmentCanConfigureRelay(environmentId);
  const write = useEnvironmentScope(environmentId, AuthRelayWriteScope);
  const command = useAtomCommand(dockyardLink, { reportFailure: false });
  const state = useLocalDockyardLinkState(environmentId);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const opened = useRef(false);
  const status = state?.status;
  const waiting = status === "waiting";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A local server polls for the browser sign-in independently of this window.
  useEffect(() => {
    if (!configure || !write || (startup && status === "linked")) {
      return;
    }
    let stale = false;
    const check = async () => {
      const result = await command({
        target: { environmentId },
        action: startup && !status ? "startup" : "status",
      });
      if (stale) return;
      if (result._tag === "Failure") {
        setFailed(true);
        return;
      }
      setLocalDockyardLinkState(environmentId, result.value);
      setFailed(false);
      if (startup && isElectron && result.value.token && !opened.current) {
        opened.current = true;
        await openSignIn(result.value.token, result.value.origin).catch(() => setFailed(true));
      }
    };
    if (!status || waiting || !startup) {
      void check();
    }
    const timer = waiting ? window.setInterval(() => void check(), 2500) : undefined;
    const onResume = () => void check();
    window.addEventListener("focus", onResume);
    window.addEventListener("online", onResume);
    return () => {
      stale = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("online", onResume);
    };
  }, [environmentId, command, configure, write, waiting, startup, status]);
  if (!configure || !write) return null;
  const start = async () => {
    if (servedFromThisComputer()) {
      setBusy(true);
      window.location.assign("/api/dockyard/browser-login");
      return;
    }
    if (state?.status === "waiting" && state.token) {
      setFailed(false);
      await openSignIn(state.token, state.origin).catch(() => setFailed(true));
      return;
    }
    setBusy(true);
    setFailed(false);
    const result = await command({ target: { environmentId }, action: "start" });
    if (result._tag === "Failure") setFailed(true);
    else {
      setLocalDockyardLinkState(environmentId, result.value);
      if (result.value.token) {
        await openSignIn(result.value.token, result.value.origin).catch(() => setFailed(true));
      }
    }
    setBusy(false);
  };
  const stop = async (action: "signOut" | "unlink") => {
    setBusy(true);
    const result = await command({ target: { environmentId }, action });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailed(true);
      return;
    }
    setFailed(false);
    setLocalDockyardLinkState(environmentId, result.value);
  };
  const linked = state?.status === "linked";
  const linkedAccountLabel = state?.account?.login?.trim()
    ? `@${state.account.login.trim().replace(/^@+/, "")}`
    : state?.account?.displayName?.trim() || "";
  const linkedTitle = linkedAccountLabel
    ? gt`Connected as ${{ account: linkedAccountLabel }}`
    : gt`Connected`;
  // The browser-hosted server cannot hold open the connection that syncing needs.
  const description = serverRunsInPage
    ? gt`Use workstreams and the orb with your Dockyard 7 account. Threads and files stay in this browser.`
    : gt`Sync thread history and project details with your GitHub account on Dockyard 7. Files and execution stay on this machine.`;
  if (startup) {
    if ((!state && !failed && !busy) || linked) return null;
    const actionLabel = failed
      ? gt`Try again`
      : waiting && isElectron
        ? gt`Open in browser`
        : gt`Sign in with GitHub`;
    return (
      <Dialog open disablePointerDismissal onOpenChange={() => undefined}>
        <DialogPopup showCloseButton={false} data-dockyard-startup-gate="true">
          <DialogHeader>
            <DialogTitle>{gt`Sign in to Dockyard 7`}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              {waiting && isElectron ? (
                <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3.5 py-3 text-xs text-muted-foreground">
                  <Spinner size="xs" tone="muted" />
                  <span>{gt`Waiting for browser sign-in…`}</span>
                </div>
              ) : null}

              {failed ? (
                <p role="alert" className="text-xs text-destructive">
                  {gt`Could not connect. Try again.`}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button disabled={busy} aria-busy={busy} onClick={() => void start()}>
              {busy ? <Spinner size="xs" /> : null}
              {actionLabel}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    );
  }
  return (
    <SettingsSection title="D7" id="d7-machines">
      <SettingsRow
        title={
          waiting ? gt`Signing in to Dockyard 7…` : linked ? linkedTitle : gt`Sign in to Dockyard 7`
        }
        description={
          failed
            ? gt`Could not connect. Try again.`
            : waiting
              ? gt`Complete sign-in in your browser.`
              : linked && !serverRunsInPage
                ? gt`Signing out stops remote access and sync. Your history stays in D7.`
                : description
        }
        control={
          <div className="flex gap-2">
            {linked ? (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void stop("signOut")}
              >{gt`Sign out`}</Button>
            ) : (
              <Button disabled={busy} onClick={() => void start()}>
                {failed
                  ? gt`Try again`
                  : waiting && isElectron
                    ? gt`Open in browser`
                    : gt`Sign in with GitHub`}
              </Button>
            )}
            {linked || state?.status === "signedOut" ? (
              <Unlink label={gt`This machine`} onUnlink={() => stop("unlink")} />
            ) : null}
          </div>
        }
      />
    </SettingsSection>
  );
}
