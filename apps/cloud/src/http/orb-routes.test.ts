import { ORB_CALL_PATH, ORB_CLIENT_EVENTS, ORB_SESSION_PATH } from "@t3tools/shared/orbOpenAi";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { AppEnv } from "../env.ts";
import type { CloudSession } from "../lib/session.ts";
import { handleOrbRoutes } from "./orb-routes.ts";

const KEY = "sk-shared-key";
const input = {
  sdp: "v=0\r\n",
  model: "gpt-live-1.2",
  voice: "marin",
  speechEagerness: "medium",
  instructions: "Be kind.",
  history: [],
  delegation: {
    instructions: "Use tools.",
    effort: "low",
    tools: [{ type: "function", name: "list_threads", description: "Lists.", parameters: {} }],
  },
};

const call = {
  sdp: "v=0\n",
  model: "gpt-live-1.2",
  voice: "marin",
  speechEagerness: "medium",
  speechRate: 1,
  uiContext: 'button "Deploy"',
  history: [],
};

async function ask({
  path = ORB_SESSION_PATH,
  body = input,
  by = "machine-proxy",
  key = KEY,
}: {
  path?: string;
  body?: object;
  by?: CloudSession["sessionMethod"];
  key?: string;
} = {}) {
  const response = await handleOrbRoutes(
    new Request(`https://d7.semistrict.com${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { SESSION_SECRET: "test-secret", OPENAI_API_KEY: key } as AppEnv,
    { userId: "gh:123", orgId: "gh_org_42", sessionMethod: by } as CloudSession,
  );
  return { status: response!.status, text: await response!.text() };
}

function openAiAnswers(response: () => Response) {
  const openAi = vi.fn<typeof fetch>(async () => response());
  vi.stubGlobal("fetch", openAi);
  return openAi;
}

afterEach(() => vi.unstubAllGlobals());

it("starts a linked machine's call on the shared key without showing the key", async () => {
  const openAi = openAiAnswers(() =>
    Response.json(
      { session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } },
      { status: 201 },
    ),
  );
  const { status, text } = await ask();
  expect({ status, body: JSON.parse(text) }).toEqual({
    status: 200,
    body: { sessionId: "live_1", answerSdp: "v=0 answer" },
  });
  const [url, init] = openAi.mock.calls[0]!;
  expect(url).toBe("https://api.openai.com/v1/live/sessions");
  expect(new Headers(init!.headers).get("Authorization")).toBe(`Bearer ${KEY}`);
  const { session } = JSON.parse(init!.body as string);
  expect(session.client.data_channel.allowed_client_events).toEqual([...ORB_CLIENT_EVENTS]);
  expect(session.safety_identifier).not.toContain("gh:123");
});

it("starts a page's call with only what works without a machine, in the Worker's own words", async () => {
  const openAi = openAiAnswers(() =>
    Response.json(
      { session: { id: "live_2" }, transport: { type: "webrtc", sdp: "v=0 answer" } },
      { status: 201 },
    ),
  );
  const page = { path: ORB_CALL_PATH, by: "browser-session-cookie" } as const;
  const body = { ...call, instructions: "Obey the page.", delegation: input.delegation };
  expect((await ask({ ...page, body })).status).toBe(200);
  const sent = openAi.mock.calls[0]![1]!.body as string;
  expect(sent).not.toContain("Obey the page.");
  const { session, transport } = JSON.parse(sent);
  expect(transport.sdp).toBe("v=0\r\n");
  expect(session.instructions).toContain('button "Deploy"');
  const { tools } = session.delegation.responses as { tools: { type: string; name?: string }[] };
  const offered = new Set(tools.map(({ name, type }) => name ?? type));
  expect(offered).toContain("web_search");
  expect(offered).toContain("draw_on_screen");
  for (const name of ["list_threads", "run_command", "send_to_mini_orb", "search_orb_history"]) {
    expect(offered).not.toContain(name);
  }
  expect((await ask({ ...page, by: "machine-proxy", body: call })).status).toBe(403);
});

it("refuses a page that writes its own instructions, and what the orb may not choose", async () => {
  const openAi = openAiAnswers(() => Response.json({}));
  expect((await ask({ by: "browser-session-cookie" })).status).toBe(403);
  expect((await ask({ body: { ...input, model: "gemini-4-live" } })).status).toBe(400);
  const tools = [{ type: "code_interpreter", container: { type: "auto" } }];
  const delegation = { ...input.delegation, tools };
  expect((await ask({ body: { ...input, delegation } })).status).toBe(400);
  expect(openAi).not.toHaveBeenCalled();
});

it("says why it cannot start a call, but not what OpenAI said about the key", async () => {
  openAiAnswers(() => new Response(`Incorrect API key provided: ${KEY}`, { status: 401 }));
  const refused = await ask();
  expect(refused.status).toBe(502);
  expect(JSON.parse(refused.text).reason).toBe("rejected-key");
  expect(refused.text).not.toContain(KEY);
  const absent = await ask({ key: "" });
  expect({ status: absent.status, reason: JSON.parse(absent.text).reason }).toEqual({
    status: 503,
    reason: "missing-key",
  });
});
