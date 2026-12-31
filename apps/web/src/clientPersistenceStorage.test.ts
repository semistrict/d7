import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function getTestWindow(): Window & typeof globalThis {
  const localStorage = createLocalStorageStub();
  const testWindow = {
    localStorage,
  } as Window & typeof globalThis;
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("localStorage", localStorage);
  return testWindow;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clientPersistenceStorage", () => {
  it.each(['{"wordWrap":'])(
    "does not treat malformed saved settings as absent: %s",
    async (value) => {
      const testWindow = getTestWindow();
      testWindow.localStorage.setItem("t3code:client-settings:v1", value);
      const { readBrowserClientSettings } = await import("./clientPersistenceStorage");

      expect(() => readBrowserClientSettings()).toThrow(
        expect.objectContaining({
          _tag: "LocalStorageOperationError",
          operation: "decode",
          storageKey: "t3code:client-settings:v1",
        }),
      );
      expect(testWindow.localStorage.getItem("t3code:client-settings:v1")).toBe(value);
    },
  );
});

it("merges offline changes with D7 preferences without uploading other settings", async () => {
  const browser = getTestWindow();
  Object.assign(browser, {
    __DOCKYARD_CLOUD__: true,
    __D7_RELAY__: { relayUrl: "https://d7.example", accountId: "owner" },
  });
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ loadBalancingEnabled: true }))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(
      Response.json({ loadBalancingEnabled: false, inAppNotificationsEnabled: false }),
    );
  vi.stubGlobal("fetch", fetchMock);
  const { syncBrowserPreferences } = await import("./clientPersistenceStorage");
  const first = await syncBrowserPreferences();
  expect(first?.loadBalancingEnabled).toBe(true);
  await syncBrowserPreferences({
    ...first!,
    loadBalancingEnabled: false,
    voiceMicrophone: "usb",
    loadBalancingWeights: { local: 10 },
    telemetryTier: "off",
  });
  const merged = await syncBrowserPreferences();
  expect(merged).toMatchObject({
    inAppNotificationsEnabled: false,
    voiceMicrophone: "usb",
    loadBalancingWeights: { local: 10 },
    telemetryTier: "off",
  });
  expect(fetchMock).toHaveBeenLastCalledWith(
    "/api/dockyard/preferences",
    expect.objectContaining({
      body: JSON.stringify({ loadBalancingEnabled: false }),
      headers: expect.objectContaining({ "X-D7-Account": "owner" }),
    }),
  );
  expect(browser.localStorage.getItem("t3code:client-settings:v1")).toBeNull();
});
