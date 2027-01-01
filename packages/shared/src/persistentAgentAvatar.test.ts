import { describe, expect, it } from "vite-plus/test";

import {
  buildPersistentAgentAvatar,
  resolvePersistentAgentAvatarSeed,
  resolvePersistentAgentAvatarTint,
} from "./persistentAgentAvatar.ts";

describe("persistentAgentAvatar", () => {
  it("generates a deterministic funky avatar spec from a seed", () => {
    const first = buildPersistentAgentAvatar("triage-bot:thread-1");
    const second = buildPersistentAgentAvatar("triage-bot:thread-1");
    expect(first).toEqual(second);
    expect(first.viewBox).toBe("0 0 32 32");
    expect(first.shapes.length).toBeGreaterThan(5);
  });

  it("derives a deterministic hex tint color matching the seed palette", () => {
    const first = resolvePersistentAgentAvatarTint("workstream:ws_alpha");
    const second = resolvePersistentAgentAvatarTint("workstream:ws_alpha");
    expect(first).toBe(second);
    expect(first).toMatch(/^#[0-9A-F]{6}$/i);

    const tints = new Set(
      Array.from({ length: 64 }, (_, index) =>
        resolvePersistentAgentAvatarTint(`workstream:ws_${index}`),
      ),
    );
    expect(tints.size).toBe(12);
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
