import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  linkedEnvironmentName,
  linkedEnvironmentNames,
  linkedEnvironmentsUnavailable,
  linkRequestDisplay,
  offersLinkedEnvironments,
  peerLinkStatusText,
} from "./linkRequest.ts";

describe("linkRequest helpers", () => {
  it("detects when an environment offers linked environments", () => {
    expect(
      offersLinkedEnvironments({
        environment: { capabilities: { peerLinks: true } } as never,
      }),
    ).toBe(true);
    expect(
      offersLinkedEnvironments({
        environment: { capabilities: { peerLinks: true } } as never,
        managedPolicy: { limits: { linkedEnvironments: false } } as never,
      }),
    ).toBe(false);
    expect(
      linkedEnvironmentsUnavailable({
        saved: true,
        connected: false,
        canRead: true,
        config: null,
      }),
    ).toContain("Connect this environment");
  });

  it("prefers local catalog labels over remote labels", () => {
    const envId = EnvironmentId.make("env-box");
    const map = linkedEnvironmentNames({
      links: [{ environmentId: envId, label: "Box" }],
      environments: [{ environmentId: envId, label: "My Build Box" }],
    });
    expect(map.get(envId)).toBe("My Build Box");
    expect(
      linkedEnvironmentName({
        links: [{ environmentId: envId, label: "Box" }],
        environmentId: envId,
        localLabel: null,
      }),
    ).toBe("Box");
  });

  it("formats peer link status text", () => {
    expect(peerLinkStatusText({ kind: "reachable", expiresInDays: null })).toBe("Online");
    expect(peerLinkStatusText({ kind: "unreachable", detail: null })).toBe("Offline");
    expect(peerLinkStatusText({ kind: "unreachable", detail: "Turned off" })).toBe("Turned off");
  });

  it("renders historical link_request items as read-only summaries", () => {
    expect(
      linkRequestDisplay(
        { linkStatus: "linked", linkedLabel: "Box", linkedAccess: "auto" },
        "local",
        (access) => access,
      ),
    ).toEqual({
      kind: "answered",
      outcome: "linked",
      label: "Linked Box · auto",
    });
    expect(linkRequestDisplay({ linkStatus: "pending" }, "local", (access) => access)).toEqual({
      kind: "answered",
      outcome: "ended",
      label: "Request ended",
    });
  });
});
