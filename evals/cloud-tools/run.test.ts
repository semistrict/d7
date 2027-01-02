import { TRANSACT_TOOL_NAME } from "@t3tools/contracts/dockyardProtocol";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { cases, grade } from "./cases.ts";
import { openCloud } from "./org.ts";
import { callSpecialized, hasSpecializedTool, specializedTools } from "./specialized.ts";

let cloud: Awaited<ReturnType<typeof openCloud>>;
beforeAll(async () => {
  cloud = await openCloud();
});
afterAll(() => cloud.close());

describe("cloud-tools cases", () => {
  it.each(cases)("$id passes for its solution and fails for doing nothing", async (entry) => {
    const org = await cloud.createOrg();
    const before = await org.read();
    expect(grade(entry, before, before, "")).not.toEqual([]);

    const { code, reply } = entry.solution(org);
    expect(await org.call(TRANSACT_TOOL_NAME, { code })).toMatchObject({ isError: false });
    expect(grade(entry, before, await org.read(), reply)).toEqual([]);
  });

  it("answers every specialized tool it offers, in the shape it had", async () => {
    expect(specializedTools.filter(({ name }) => !hasSpecializedTool(name))).toEqual([]);

    const org = await cloud.createOrg();
    const { text } = await callSpecialized(org.call, "d7_list_workstreams", {});
    expect(JSON.parse(text)).toMatchObject({ workstreams: { length: 6 } });
    const refused = await callSpecialized(org.call, "d7_get_workstream", { workstreamId: "ws_no" });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining("not found") });
  });
});
