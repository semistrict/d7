import { TRANSACT_TOOL_NAME } from "@t3tools/contracts/dockyardProtocol";
import { describe, expect, it, vi } from "vite-plus/test";

import { cases, grade } from "./cases.ts";
import { createOrg } from "./org.ts";
import { callSpecialized, hasSpecializedTool, specializedTools } from "./specialized.ts";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- cloudflare:workers is a Workers runtime virtual module unavailable in Node tests
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

describe("cloud-tools cases", () => {
  it.each(cases)("$id passes for its solution and fails for doing nothing", async (entry) => {
    const org = await createOrg();
    const before = await org.read();
    expect(grade(entry, before, before, "")).not.toEqual([]);

    const { code, reply } = entry.solution(org);
    expect(await org.call(TRANSACT_TOOL_NAME, { code })).toMatchObject({ isError: false });
    expect(grade(entry, before, await org.read(), reply)).toEqual([]);
  });

  it("answers every specialized tool it offers, in the shape it had", async () => {
    expect(specializedTools.filter(({ name }) => !hasSpecializedTool(name))).toEqual([]);

    const org = await createOrg();
    const { text } = await callSpecialized(org.call, "d7_list_workstreams", {});
    expect(JSON.parse(text)).toMatchObject({ workstreams: { length: 6 } });
    const refused = await callSpecialized(org.call, "d7_get_workstream", { workstreamId: "ws_no" });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining("not found") });
  });
});
