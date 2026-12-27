import { GitForkIcon, GithubIcon, GitlabIcon, MonitorIcon, UserRoundIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { authPage, AuthSelect } from "./auth-layout.tsx";
import type { ForgeKind } from "./forge/types.ts";

function DevLogin({ returnTo }: { returnTo: string }) {
  return (
    <details className="border-t pt-4">
      <summary className="cursor-pointer font-medium">Local development sign-in</summary>
      <div className="mt-4 flex flex-wrap gap-2">
        {["alice", "bob"].map((login) => (
          <form key={login} method="post" action="/api/auth/dev-login">
            <input type="hidden" name="login" value={login} />
            <input
              type="hidden"
              name="name"
              value={login === "alice" ? "Alice Dev" : "Bob Teammate"}
            />
            <input type="hidden" name="teams" value="core,platform" />
            <input type="hidden" name="returnTo" value={returnTo} />
            <Button variant="outline" type="submit">
              Sign in as @{login}
            </Button>
          </form>
        ))}
      </div>
      <form method="post" action="/api/auth/dev-login" className="mt-4 grid gap-3 sm:grid-cols-2">
        <input type="hidden" name="returnTo" value={returnTo} />
        <Input nativeInput name="login" aria-label="Username" defaultValue="alice" required />
        <Input nativeInput name="name" aria-label="Display name" placeholder="Display name" />
        <Input
          nativeInput
          name="org"
          aria-label="Organization slug"
          placeholder="Organization slug"
        />
        <AuthSelect name="role" aria-label="Role">
          <option value="admin">Admin</option>
          <option value="member">Member</option>
          <option value="viewer">Viewer</option>
        </AuthSelect>
        <Input
          nativeInput
          name="teams"
          aria-label="Teams, comma-separated"
          defaultValue="core,platform"
        />
        <Button variant="outline" type="submit">
          Sign in to dev org
        </Button>
      </form>
    </details>
  );
}

export function renderForgeLoginPage(params: {
  readonly providerName: string;
  readonly providerKind?: ForgeKind;
  readonly providerHost?: string;
  readonly startHref: string;
  readonly returnTo: string;
  readonly devLocalLoginEnabled: boolean;
  readonly error?: string | null;
}): Response {
  const { providerName, providerKind = "github", providerHost } = params;
  const Icon = { github: GithubIcon, gitlab: GitlabIcon, gitea: GitForkIcon }[providerKind];
  return authPage({
    title: "Sign in to Dockyard 7",
    description: (
      <>
        Use your {providerName} account
        {providerHost && (
          <>
            {" "}
            on <bdi>{providerHost}</bdi>
          </>
        )}{" "}
        to sync your organizations, teams and repositories.
      </>
    ),
    error: params.error ?? null,
    children: (
      <>
        <div className="grid" id="login-card" data-return-to={params.returnTo}>
          <Button size="lg" render={<a id="start-btn" href={params.startHref} />}>
            <Icon aria-hidden />
            Sign in with {providerName}
          </Button>
        </div>
        {params.devLocalLoginEnabled && <DevLogin returnTo={params.returnTo} />}
      </>
    ),
  });
}

function Account({
  login,
  displayName,
  email,
}: {
  login: string;
  displayName: string;
  email?: string | null;
}) {
  const name = displayName.trim();
  return (
    <div className="flex items-center gap-3">
      <UserRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div>
        <p className="font-medium">
          @<bdi>{login}</bdi>
          {name && name.toLowerCase() !== login.toLowerCase() && (
            <>
              {" "}
              · <bdi>{name}</bdi>
            </>
          )}
        </p>
        {email && (
          <p className="text-muted-foreground">
            <bdi>{email}</bdi>
          </p>
        )}
      </div>
    </div>
  );
}

export function renderWaitlistPage(params: {
  readonly providerName: string;
  readonly login: string;
  readonly displayName: string;
  readonly email: string | null;
}): Response {
  return authPage({
    title: "You’re on the waitlist",
    description: `Dockyard 7 is invite-only. You can sign in with this ${params.providerName} account once your access is approved.`,
    status: 403,
    children: (
      <>
        <Account {...params} />
        <Button variant="outline" size="multiline" render={<a href="/api/auth/login?start=1" />}>
          Sign in with a different account
        </Button>
      </>
    ),
  });
}

export function renderLocalBrowserConnectPage(params: {
  readonly label: string;
  readonly login: string;
  readonly displayName: string;
  readonly token: string;
  readonly error?: string | null;
}): Response {
  return authPage({
    title: "Connect this computer",
    description: "Sync threads, workstreams and projects with your Dockyard 7 account.",
    error: params.error ?? null,
    status: params.error ? 409 : 200,
    children: (
      <>
        <div className="grid gap-3 rounded-lg border p-4">
          <div className="flex items-center gap-3">
            <MonitorIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <bdi>{params.label}</bdi>
          </div>
          <Account {...params} />
        </div>
        <form method="post" action="/api/auth/local-browser" className="grid">
          <input type="hidden" name="token" value={params.token} />
          <Button type="submit" size="multiline">
            Continue as @{params.login}
          </Button>
        </form>
      </>
    ),
  });
}

export function renderLocalBrowserErrorPage(params: {
  readonly title: string;
  readonly message: string;
  readonly status: number;
  readonly returnHref?: string;
}): Response {
  return authPage({
    title: params.title,
    description: params.message,
    status: params.status,
    children: (
      <Button variant="outline" render={<a href={params.returnHref ?? "/api/auth/login"} />}>
        Switch account
      </Button>
    ),
  });
}
