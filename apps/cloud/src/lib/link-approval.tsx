import { LinkIcon, MessageSquareTextIcon, ZapIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { authPage, AuthSelect } from "./auth-layout.tsx";

interface Approval {
  source: string;
  sourceName?: string | null;
  requestedBy?: string | null;
  requireConfirmation?: boolean;
  error?: string | null;
  organization: string;
  login: string;
  status: string;
  personal: boolean;
  choices: ReadonlyArray<{ name: string; personal: boolean; href: string }>;
  action: string;
  notifications: boolean;
  launches: boolean;
  canEnable: boolean;
}

const switchWorkspace = `
  const workspace = document.getElementById("workspace");
  workspace.addEventListener("change", () => {
    if (!workspace.value) return;
    workspace.disabled = true;
    const submit = document.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    location.replace(workspace.value);
  });
  workspace.disabled = false;
`;

function workspaceLabel(name: string, personal: boolean) {
  return personal ? name + " (personal)" : name;
}

function Workspace({ organization, personal, choices }: Approval) {
  const current = workspaceLabel(organization, personal);
  if (!choices.length)
    return (
      <p>
        Dockyard 7 workspace{" "}
        <strong>
          <bdi>{current}</bdi>
        </strong>
      </p>
    );
  return (
    <div className="grid gap-2">
      <Label htmlFor="workspace">Dockyard 7 workspace</Label>
      <AuthSelect id="workspace" autoComplete="off" disabled defaultValue="">
        <option value="">{current}</option>
        {choices.map(({ name, personal, href }) => (
          <option key={href} value={href}>
            {workspaceLabel(name, personal)}
          </option>
        ))}
      </AuthSelect>
      <noscript>
        {choices.map(({ name, personal, href }) => (
          <Button key={href} variant="link" size="multiline" render={<a href={href} />}>
            {workspaceLabel(name, personal)}
          </Button>
        ))}
      </noscript>
    </div>
  );
}

function Permission({
  label,
  action,
  scope,
  enabled,
  canEnable,
  children,
}: {
  label: string;
  action: string;
  scope: "launches" | "notifications";
  enabled: boolean;
  canEnable: boolean;
  children: React.ReactNode;
}) {
  if (!enabled && !canEnable) return null;
  const url = action ? new URL(action) : null;
  url?.searchParams.set("action", scope);
  return (
    <section className="grid gap-2 border-t pt-3">
      <h2 className="font-semibold">
        {label}
        {enabled ? " enabled" : ""}
      </h2>
      <p className="text-muted-foreground">{children}</p>
      {!enabled && url && (
        <form action={url.href} method="post">
          <Button variant="outline" type="submit">
            Enable {label.toLowerCase()}
          </Button>
        </form>
      )}
    </section>
  );
}

export function renderLinkApproval(input: Approval) {
  const active = input.status === "active";
  const pending = input.status === "pending";
  if (!pending && !active) {
    return authPage({
      title: input.status === "expired" ? "Request expired" : "Hotbed disconnected",
      description: "Return to Hotbed to start a new connection request.",
      consent: true,
      children: (
        <Button variant="outline" render={<a href="/" />}>
          Open Dockyard 7
        </Button>
      ),
    });
  }
  return authPage({
    title: pending ? "Connect Hotbed" : "Hotbed is connected",
    description: pending
      ? "Choose where to receive review feedback."
      : "You can return to Hotbed. Disconnecting cancels pending deliveries. It cannot recall work already sent to your computer.",
    consent: true,
    error: pending ? (input.error ?? null) : null,
    ...(pending && input.choices.length ? { script: switchWorkspace } : {}),
    children: (
      <>
        <div className="grid gap-3 rounded-lg border bg-card p-3 sm:gap-4 sm:p-4">
          <div className="grid gap-1">
            <span className="font-medium">Hotbed organization</span>
            {input.sourceName && (
              <strong className="text-sm">
                <bdi>{input.sourceName}</bdi>
              </strong>
            )}
            <bdi className="font-mono text-xs text-muted-foreground">{input.source}</bdi>
          </div>
          <div className="grid gap-1">
            <span className="font-medium">Requested by</span>
            <bdi className="text-xs text-muted-foreground">
              {input.requestedBy ?? "Not specified by the Hotbed requester"}
            </bdi>
          </div>
          <Workspace {...input} />
        </div>
        <section className="grid gap-3">
          <h2 className="font-semibold">What Hotbed can do</h2>
          <ul className="grid gap-2 leading-5 sm:gap-3">
            <li className="flex gap-3">
              <LinkIcon aria-hidden className="mt-1 size-4 shrink-0 text-primary" />
              <span>
                Look up links to{" "}
                {input.personal
                  ? "all your synced threads"
                  : "your shared and workstream threads in this workspace"}
                .
              </span>
            </li>
            <li className="flex gap-3">
              <MessageSquareTextIcon aria-hidden className="mt-1 size-4 shrink-0 text-primary" />
              <span>Send reviews to those threads, even when your computer is offline.</span>
            </li>
            <li className="flex gap-3">
              <ZapIcon aria-hidden className="mt-1 size-4 shrink-0 text-primary" />
              <span>
                Start agents with the thread’s permissions, including when your computer reconnects.
              </span>
            </li>
          </ul>
        </section>
        {active && (
          <>
            <Permission
              label="Notifications"
              action={input.action}
              scope="notifications"
              enabled={input.notifications}
              canEnable={input.canEnable}
            >
              Allow question answers and dismissals, interventions, agent messages, memory and agent
              updates, and CI failures in the same threads. These can start agents after reconnect.
            </Permission>
            <Permission
              label="Failure watches"
              action={input.action}
              scope="launches"
              enabled={input.launches}
              canEnable={input.canEnable}
            >
              Allow Hotbed to launch new agents in isolated worktrees using a linked thread’s
              project, model and permissions, including after reconnect.
            </Permission>
          </>
        )}
        {pending && (
          <p className="text-sm text-muted-foreground">
            Only connect if you started this request yourself and recognize the Hotbed organization
            above.
          </p>
        )}
        {pending && input.action ? (
          <form method="post" action={input.action} className="grid gap-3 border-t pt-3 sm:pt-4">
            <div className="grid gap-1.5">
              <Label htmlFor="confirm">
                {input.requireConfirmation
                  ? "Confirmation code from Hotbed"
                  : "Confirm request (confirmation code or Hotbed organization ID)"}
              </Label>
              <Input
                nativeInput
                id="confirm"
                name="confirm"
                required
                autoComplete="off"
                placeholder={input.requireConfirmation ? "XXXX-XXXX" : input.source}
              />
            </div>
            <footer className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-muted-foreground">
                Signed in as <bdi className="font-medium text-foreground">@{input.login}</bdi>
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" render={<a href="/" />}>
                  Cancel
                </Button>
                <Button type="submit">Connect Hotbed</Button>
              </div>
            </footer>
          </form>
        ) : (
          <footer className="flex flex-wrap items-center justify-between gap-3 border-t pt-3 sm:pt-4">
            <p className="text-xs text-muted-foreground">
              Signed in as <bdi className="font-medium text-foreground">@{input.login}</bdi>
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {pending && (
                <Button variant="outline" render={<a href="/" />}>
                  Cancel
                </Button>
              )}
              {input.action ? (
                <form method="post" action={input.action}>
                  <Button type="submit" variant={active ? "destructive-outline" : "default"}>
                    {active ? "Disconnect Hotbed" : "Connect Hotbed"}
                  </Button>
                </form>
              ) : (
                <p>Only a workspace administrator can manage this connection.</p>
              )}
            </div>
          </footer>
        )}
      </>
    ),
  });
}
