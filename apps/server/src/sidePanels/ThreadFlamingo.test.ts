import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { SidePanelId, type ThreadSidePanel } from "@t3tools/contracts/sidePanel";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as DockyardLink from "../cloud/DockyardLink.ts";
import * as FlamingoClient from "../cloud/FlamingoClient.ts";
import * as ThreadFlamingo from "./ThreadFlamingo.ts";

const ACTIVE = `tnt_${"a".repeat(20)}`;
const TEAM = `tnt_${"b".repeat(20)}`;
const ELSEWHERE = `tnt_${"c".repeat(20)}`;
const THREAD = ThreadId.make("thread");

const panelIn = (organization: string): ThreadSidePanel => ({
  id: SidePanelId.make(organization),
  name: "Board",
  url: `https://flamingo.semistrict.com/sites/${organization}/db_1/board/`,
});

/** Dockyard 7 and Flamingo, as far as an agent's calls reach them. */
function fakeServices() {
  const state = { active: ACTIVE, signIns: 0, endedTokens: new Set<string>() };

  const mcp = (token: string, message: { id?: number; method: string; params?: any }) => {
    if (state.endedTokens.has(token)) return new Response(null, { status: 401 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
    switch (message.method) {
      case "initialize":
        return reply({
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "flamingo", version: "1" },
        });
      case "tools/call":
        return message.params.name === "whoami"
          ? reply({ content: [{ type: "text", text: token }] })
          : reply({ isError: true, content: [{ type: "text", text: "No such database." }] });
      default:
        return new Response(null, { status: 202 });
    }
  };

  const answer = async (request: Request) => {
    const url = new URL(request.url);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    switch (`${url.origin}${url.pathname}`) {
      case "https://d7.example.test/api/dockyard/flamingo/agent": {
        expect(request.headers.get("authorization")).toBe("D7-Machine machine-key");
        const { organization = state.active } = (await request.json()) as { organization?: string };
        return organization === ELSEWHERE
          ? Response.json({ error: "Not a member.", code: "not-member" }, { status: 403 })
          : Response.json({ assertion: organization, organization });
      }
      case "https://flamingo.semistrict.com/oauth/token": {
        const form = new URLSearchParams(await request.text());
        expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
        state.signIns += 1;
        return Response.json({
          access_token: `${form.get("assertion")} #${state.signIns}`,
          expires_in: 900,
        });
      }
      case "https://flamingo.semistrict.com/mcp":
        return mcp(
          request.headers.get("authorization")!.replace("Bearer ", ""),
          (await request.json()) as never,
        );
      default:
        throw new Error(`Unexpected request to ${request.url}`);
    }
  };

  const layerHttp = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      HttpClientRequest.toWeb(request).pipe(
        Effect.flatMap((web) => Effect.promise(() => answer(web))),
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
        Effect.orDie,
      ),
    ),
  );
  const layerLink = Layer.succeed(
    DockyardLink.DockyardLink,
    DockyardLink.DockyardLink.of({
      command: () => Effect.succeed({ status: "linked", origin: "https://d7.example.test" }),
      credentials: Effect.succeed({
        origin: "https://d7.example.test",
        key: "machine-key",
        environmentId: "environment",
      }),
      prepareBrowserLogin: Effect.succeed(null),
      completeBrowserLogin: () =>
        Effect.succeed({ status: "linked", origin: "https://d7.example.test" }),
    }),
  );
  return {
    state,
    layer: ThreadFlamingo.layer.pipe(
      Layer.provide(FlamingoClient.layer),
      Layer.provide([layerHttp, layerLink]),
    ),
  };
}

const whoami = Effect.fnUntraced(function* (panels: ReadonlyArray<ThreadSidePanel>) {
  const flamingo = yield* ThreadFlamingo.ThreadFlamingo;
  return FlamingoClient.flamingoText(yield* flamingo.callTool(THREAD, panels, "whoami", {}));
});

describe("ThreadFlamingo", () => {
  it.effect("keeps a thread in the workspace its pages are in", () => {
    const { state, layer } = fakeServices();
    return Effect.gen(function* () {
      expect(yield* whoami([])).toBe(`${ACTIVE} #1`);
      // The user switches workspace elsewhere while the agent is still building.
      state.active = TEAM;
      expect(yield* whoami([])).toContain(ACTIVE);
      expect(yield* whoami([panelIn(ELSEWHERE)])).toContain(ACTIVE);
      expect(yield* whoami([panelIn(TEAM)])).toContain(TEAM);
    }).pipe(Effect.provide(layer));
  });

  it.effect("signs in again when a token ended early, and passes on what Flamingo refuses", () => {
    const { state, layer } = fakeServices();
    return Effect.gen(function* () {
      const token = yield* whoami([]);
      state.endedTokens.add(token);
      expect(yield* whoami([])).not.toBe(token);

      const flamingo = yield* ThreadFlamingo.ThreadFlamingo;
      const error = yield* Effect.flip(flamingo.callTool(THREAD, [], "database_inspect", {}));
      expect(error.message).toBe("No such database.");
    }).pipe(Effect.provide(layer));
  });
});
