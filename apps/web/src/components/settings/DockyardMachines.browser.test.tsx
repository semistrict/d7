import { RegistryProvider } from "@effect/atom-react";
import { AuthAdministrativeClientScopes, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentSession } from "~/state/session";
import { act, fakeTimers, render } from "../../../test/render";
import { DockyardOrgSwitcher } from "../cloud/DockyardOrgSwitcher";
import {
  SharedThreadsSidebarSection,
  WorkstreamsSidebarSection,
} from "../cloud/multiplayer/WorkstreamsSidebarSection";
import { SidebarProvider } from "../ui/sidebar";
import {
  DockyardMachines,
  setLocalDockyardLinkState,
  unlinkDockyardEnvironment,
} from "./DockyardMachines";
import "~/index.css";

it("offers linking from the local app and identifies offline machines for removal", async () => {
  vi.stubGlobal("__DOCKYARD_CLOUD__", true);
  vi.stubGlobal("__D7_RELAY__", { accountId: "owner", relayUrl: "https://d7.example" });
  const machines = [{ id: "local", label: "Office Mac", online: false }];
  const request = vi.fn(async () => Response.json(machines));
  vi.stubGlobal("fetch", request);
  try {
    await using screen = await render(<DockyardMachines />);
    await expect.element(screen.getByText("Office Mac")).toBeVisible();
    await expect.element(screen.getByText("Offline")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Unlink" })).toBeVisible();
    await expect.element(screen.getByText(/sync automatically/)).toBeVisible();
    expect(request).toHaveBeenCalledWith(
      "/api/dockyard/machines",
      expect.objectContaining({ method: "POST", headers: { "X-D7-Account": "owner" } }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("disambiguates duplicate machine rows and only unlinks offline entries by environmentId", async () => {
  vi.stubGlobal("__DOCKYARD_CLOUD__", true);
  vi.stubGlobal("__D7_RELAY__", { accountId: "owner", relayUrl: "https://d7.example" });
  const envOffline = EnvironmentId.make("env-aaaa1111");
  const envOnline = EnvironmentId.make("env-bbbb2222");
  const machines = [
    {
      id: "m-offline",
      environmentId: envOffline,
      label: "Ramon's MacBook Pro",
      online: false,
      linkedAt: "2026-12-20T00:00:00.000Z",
    },
    {
      id: "m-online",
      environmentId: envOnline,
      label: "Ramon's MacBook Pro",
      online: true,
      linkedAt: "2026-12-28T00:00:00.000Z",
    },
  ];
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      return Response.json(machines);
    }),
  );
  try {
    await using screen = await render(<DockyardMachines />);
    await expect.element(screen.getByText("Ramon's MacBook Pro (aaaa)")).toBeVisible();
    await expect.element(screen.getByText("Ramon's MacBook Pro (bbbb)")).toBeVisible();

    // Online machines are never unlinked by unlinkDockyardEnvironment.
    expect(await unlinkDockyardEnvironment(envOnline)).toBe(false);
    expect(calls.some((url) => url.includes("action=unlink"))).toBe(false);

    // Offline machines are unlinked by their machine id.
    expect(await unlinkDockyardEnvironment(envOffline)).toBe(true);
    expect(calls).toContain("/api/dockyard/machines?action=unlink&id=m-offline");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("shows relative last seen timestamps for offline machines and omits last seen for online and pending machines", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(new Date("2026-12-29T12:00:00.000Z"));
  vi.stubGlobal("__DOCKYARD_CLOUD__", true);
  vi.stubGlobal("__D7_RELAY__", { accountId: "owner", relayUrl: "https://d7.example" });
  const fiveMinutesAgo = "2026-12-29T11:55:00.000Z";
  const justNow = "2026-12-29T11:59:50.000Z";
  const machines = [
    {
      id: "m-offline-seen",
      environmentId: EnvironmentId.make("env-1111aaaa"),
      label: "Studio Mac",
      online: false,
      linkedAt: "2026-12-20T00:00:00.000Z",
      lastSeenAt: fiveMinutesAgo,
    },
    {
      id: "m-offline-unknown",
      environmentId: EnvironmentId.make("env-2222bbbb"),
      label: "Legacy Mac",
      online: false,
      linkedAt: "2026-12-20T00:00:00.000Z",
      lastSeenAt: null,
    },
    {
      id: "m-pending",
      online: false,
      linkedAt: "2026-12-25T00:00:00.000Z",
      lastSeenAt: null,
    },
    {
      id: "m-online",
      environmentId: EnvironmentId.make("env-3333cccc"),
      label: "Active Mac",
      online: true,
      linkedAt: "2026-12-26T00:00:00.000Z",
      lastSeenAt: justNow,
    },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(machines)),
  );
  try {
    await using screen = await render(<DockyardMachines />);
    await expect.element(screen.getByText(/Offline · Last seen 5m ago · Linked/)).toBeVisible();
    await expect.element(screen.getByText(/Offline · Last seen unknown · Linked/)).toBeVisible();
    await expect.element(screen.getByText(/^Online · Linked/)).toBeVisible();
    await expect.element(screen.getByText(/^Pending · Linked/)).toBeVisible();
    const timeEl = document.querySelector(`time[datetime="${fiveMinutesAgo}"]`);
    expect(timeEl?.textContent).toBe("5m ago");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("renders the signed-in local Dockyard account in the sidebar switcher and hides on sign-out", async () => {
  const primaryEnvId = EnvironmentId.make("local-env");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/.well-known/t3/environment")) {
        return Response.json({
          environmentId: primaryEnvId,
          label: "Office Mac",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.1",
          capabilities: {},
        });
      }
      return new Response(null, { status: 404 });
    }),
  );
  setLocalDockyardLinkState(primaryEnvId, {
    status: "linked",
    origin: "http://localhost:8787",
    account: {
      userId: "user-1",
      login: "octocat",
      displayName: "Mona Lisa",
    },
  });
  try {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <DockyardOrgSwitcher />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Mona Lisa")).toBeVisible();
    await expect.element(screen.getByText("@octocat · Dockyard 7")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Dockyard 7 account menu" }));
    await expect.element(page.getByText("Open Dockyard 7")).toBeVisible();
    await expect.element(page.getByText("Connection settings")).toBeVisible();
    await expect.element(page.getByText("Sign out")).toBeVisible();
    await expect.element(page.getByText("Unlink this machine")).toBeVisible();

    await act(() => {
      setLocalDockyardLinkState(primaryEnvId, {
        status: "signedOut",
        origin: "http://localhost:8787",
      });
    });
    await expect.element(screen.getByText("Mona Lisa")).not.toBeInTheDocument();
  } finally {
    setLocalDockyardLinkState(primaryEnvId, undefined);
    vi.unstubAllGlobals();
  }
});

it("shows workstreams and shared threads as a way to sign in while signed out", async () => {
  const owner = EnvironmentId.make("owned-env");
  const session: AuthSessionState = {
    authenticated: true,
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "session",
    },
    scopes: AuthAdministrativeClientScopes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/.well-known/t3/environment")) {
        return Response.json({
          environmentId: owner,
          label: "Office Mac",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.1",
          capabilities: {},
        });
      }
      return Response.json({ error: "Not linked" }, { status: 401 });
    }),
  );
  try {
    await using screen = await render(
      <RegistryProvider
        initialValues={[
          [primaryEnvironmentIdAtom, owner],
          [environmentSession.sessionStateAtom(owner), AsyncResult.success(session)],
        ]}
      >
        <SidebarProvider>
          <WorkstreamsSidebarSection />
          <SharedThreadsSidebarSection />
        </SidebarProvider>
      </RegistryProvider>,
    );
    await expect.element(screen.getByRole("button", { name: "Workstreams" })).toBeVisible();
    const sharedThreadsToggle = screen.getByRole("button", { name: /Shared Threads/i });
    await expect.element(sharedThreadsToggle).toBeVisible();
    await expect.element(sharedThreadsToggle).toHaveAttribute("aria-expanded", "false");
    const links = screen.getByRole("link", { name: "Sign in to Dockyard 7" });
    await expect
      .element(links.first())
      .toHaveAttribute("href", "/settings/connections#d7-machines");
    expect(links.elements()).toHaveLength(1);
    await userEvent.click(sharedThreadsToggle);
    await expect.element(sharedThreadsToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "Sign in to Dockyard 7" }).elements()).toHaveLength(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
