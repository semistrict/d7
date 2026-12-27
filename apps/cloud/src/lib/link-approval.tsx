import { LinkIcon, MessageSquareTextIcon, ZapIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Label } from "~/components/ui/label";
import { authPage, AuthSelect } from "./auth-layout.tsx";

interface Approval {
  source: string;
  organization: string;
  login: string;
  status: string;
  personal: boolean;
  choices: ReadonlyArray<{ name: string; personal: boolean; href: string }>;
  action: string;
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
      : "You can return to Hotbed. Disconnecting cancels waiting reviews, but cannot recall reviews already sent to your computer.",
    consent: true,
    ...(pending && input.choices.length ? { script: switchWorkspace } : {}),
    children: (
      <>
        <div className="grid gap-3 rounded-lg border bg-card p-3 sm:gap-4 sm:p-4">
          <div className="grid gap-1">
            <span className="font-medium">Hotbed organization</span>
            <bdi className="font-mono text-xs text-muted-foreground">{input.source}</bdi>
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
        {pending && (
          <p className="text-sm text-muted-foreground">
            Only connect if you requested this and trust the Hotbed organization.
          </p>
        )}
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
      </>
    ),
  });
}
