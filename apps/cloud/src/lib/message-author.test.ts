import { describe, expect, it } from "vite-plus/test";
import { formatOrgMemberLabel } from "./message-author.ts";

describe("message-author", () => {
  it("formats org member labels in priority order", () => {
    expect(
      formatOrgMemberLabel({
        userId: "usr_1234567890",
        displayName: "Alice",
        fallbackDisplayName: "Fallback",
        githubLogin: "alicegh",
      }),
    ).toBe("Alice");

    expect(
      formatOrgMemberLabel({
        userId: "gh:1234567890",
        displayName: "gh:1234567890",
        githubLogin: "alicegh",
      }),
    ).toBe("@alicegh");

    expect(formatOrgMemberLabel({ userId: "gh:1234567890" })).toBe("gh:1234567890");
  });

  it("prefers forge display name or login over synthetic user IDs", () => {
    const sub = "gh:42";
    expect(
      formatOrgMemberLabel({
        userId: sub,
        displayName: "gh:42",
        username: "ramon",
      }),
    ).toBe("ramon");
    expect(
      formatOrgMemberLabel({
        userId: sub,
        displayName: "Ramon Custom",
        username: "ramon",
      }),
    ).toBe("Ramon Custom");
    expect(
      formatOrgMemberLabel({
        userId: sub,
        displayName: "gh:42",
        username: null,
        githubLogin: "ramon",
      }),
    ).toBe("@ramon");
  });
});
