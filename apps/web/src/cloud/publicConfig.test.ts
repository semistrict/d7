import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("keeps Dockyard discovery separate from the bundled Clerk deployment", () => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://other.example.test");
    vi.stubGlobal("window", { __DOCKYARD_CLOUD__: true });
    expect(resolveCloudPublicConfig().relayUrl).toBeNull();
    vi.stubGlobal("window", {
      __DOCKYARD_CLOUD__: true,
      __D7_RELAY__: { relayUrl: "https://relay.example.test/", accountId: "usr_owner" },
    });
    expect(resolveCloudPublicConfig().relayUrl).toBe("https://relay.example.test");
    expect(hasCloudPublicConfig()).toBe(false);
  });

  it("ignores desktop and build-time upstream accounts in this fork", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.com");
    vi.stubGlobal("window", {
      desktopBridge: {
        connectConfig: {
          clerkPublishableKey: "pk_test_desktop",
          clerkJwtTemplate: "relay",
          relayUrl: "https://relay.example.com",
        },
      },
    });
    expect(hasCloudPublicConfig()).toBe(false);
    expect(resolveCloudPublicConfig()).toMatchObject({
      clerkPublishableKey: null,
      clerkJwtTemplate: null,
      relayUrl: null,
    });
  });
});
