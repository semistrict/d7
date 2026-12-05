import { describe, expect, it } from "vite-plus/test";

import {
  buildPersistentAgentAvatar,
  resolvePersistentAgentAvatarSeed,
} from "./persistentAgentAvatar.ts";

describe("persistentAgentAvatar", () => {
  it("generates a deterministic funky avatar spec from a seed", () => {
    const first = buildPersistentAgentAvatar("triage-bot:thread-1");
    const second = buildPersistentAgentAvatar("triage-bot:thread-1");
    expect(first).toEqual(second);
    expect(first.viewBox).toBe("0 0 32 32");
    expect(first.shapes.length).toBeGreaterThan(5);
  });

  it("varies palettes and traits across different seeds", () => {
    const specs = Array.from({ length: 12 }, (_, index) =>
      JSON.stringify(buildPersistentAgentAvatar(`agent-${index}`)),
    );
    expect(new Set(specs).size).toBe(12);
  });

  it("prefers explicit avatarSeed over name and id", () => {
    expect(
      resolvePersistentAgentAvatarSeed({
        id: "thread-1",
        persistentIdentity: { name: "Triage Bot", avatarSeed: "disco-cat" },
      }),
    ).toBe("disco-cat");
    expect(
      resolvePersistentAgentAvatarSeed({
        id: "thread-1",
        persistentIdentity: { name: "Triage Bot" },
      }),
    ).toBe("Triage Bot:thread-1");
  });
});
