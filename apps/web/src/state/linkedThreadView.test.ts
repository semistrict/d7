import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { linkedThreadSurface } from "../linkedThreadSurface";
import { useConnectLinkedEnvironment } from "./linkedThreadView";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  setPrefill: vi.fn(),
  setState: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtom: () => [{ phase: "idle" }, mocks.setState],
  useAtomSet: () => mocks.setPrefill,
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
}));
vi.mock("./peerLinks", () => ({
  peerLinkEnvironment: {},
  useLinkedEnvironments: () => new Map(),
}));
vi.mock("./environments", () => ({}));
vi.mock("./query", () => ({}));
vi.mock("../lib/sideChatPane", () => ({}));

const ref = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-A"));

describe("useConnectLinkedEnvironment", () => {
  it("opens Settings → Environments with prefill when connecting to a linked machine", async () => {
    const surface = linkedThreadSurface({
      viaEnvironmentId: ref.environmentId,
      environmentId: EnvironmentId.make("env-2"),
      threadId: ThreadId.make("remote"),
      label: "Remote",
      title: null,
    });
    mocks.navigate.mockClear();
    mocks.setPrefill.mockClear();

    const result = await useConnectLinkedEnvironment(ref, surface).connect();
    expect(result).toEqual({ type: "manual", label: "Remote", host: null });
    expect(mocks.setPrefill).toHaveBeenCalledWith({
      environmentId: surface.environmentId,
      label: "Remote",
      host: null,
    });
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/settings/connections" });
  });
});
