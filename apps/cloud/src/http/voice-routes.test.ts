import {
  DOCKYARD_VOICE_MAX_AUDIO_BYTES,
  DOCKYARD_VOICE_OPENAI_MODEL,
  DOCKYARD_VOICE_OPENAI_URL,
  DOCKYARD_VOICE_REALTIME_CLIENT_SECRETS_URL,
  DOCKYARD_VOICE_REALTIME_MODEL,
  DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
  DOCKYARD_VOICE_SESSION_PATH,
  DOCKYARD_VOICE_STATUS_PATH,
  DOCKYARD_VOICE_TRANSCRIBE_PATH,
} from "@t3tools/shared/dockyardVoice";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { AppEnv } from "../env.ts";
import type { CloudSession } from "../lib/session.ts";
import { handleVoiceRoutes } from "./voice-routes.ts";

const KEY = "sk-shared-voice-key";

function openAiAnswers(response: () => Response) {
  const openAi = vi.fn<typeof fetch>(async () => response());
  vi.stubGlobal("fetch", openAi);
  return openAi;
}

function wavFormData(
  bytes: Uint8Array = new Uint8Array([1, 2, 3, 4]),
  extra?: {
    language?: string;
    keywords?: string[];
  },
) {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], "dictation.wav", { type: "audio/wav" }));
  if (extra?.language) form.set("language", extra.language);
  for (const keyword of extra?.keywords ?? []) form.append("keywords", keyword);
  return form;
}

async function callVoice(input: {
  path?: string;
  method?: string;
  body?: BodyInit | null;
  headers?: HeadersInit;
  by?: CloudSession["sessionMethod"];
  key?: string;
}) {
  const response = await handleVoiceRoutes(
    new Request(`https://d7.semistrict.com${input.path ?? DOCKYARD_VOICE_TRANSCRIBE_PATH}`, {
      method: input.method ?? "POST",
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.headers !== undefined ? { headers: input.headers } : {}),
    }),
    { SESSION_SECRET: "test-secret", OPENAI_API_KEY: input.key ?? KEY } as AppEnv,
    {
      userId: "gh:123",
      orgId: "gh_org_42",
      sessionMethod: input.by ?? "browser-session-cookie",
    } as CloudSession,
  );
  return { status: response!.status, text: await response!.text() };
}

afterEach(() => vi.unstubAllGlobals());

it("reports status availability for browser pages and linked machines", async () => {
  const readyBrowser = await callVoice({
    path: DOCKYARD_VOICE_STATUS_PATH,
    method: "GET",
    by: "browser-session-cookie",
  });
  expect({ status: readyBrowser.status, body: JSON.parse(readyBrowser.text) }).toEqual({
    status: 200,
    body: { available: true },
  });

  const readyMachine = await callVoice({
    path: DOCKYARD_VOICE_STATUS_PATH,
    method: "GET",
    by: "machine-proxy",
  });
  expect({ status: readyMachine.status, body: JSON.parse(readyMachine.text) }).toEqual({
    status: 200,
    body: { available: true },
  });

  const missingKey = await callVoice({
    path: DOCKYARD_VOICE_STATUS_PATH,
    method: "GET",
    key: "",
  });
  expect({ status: missingKey.status, body: JSON.parse(missingKey.text) }).toEqual({
    status: 200,
    body: { available: false },
  });
});

it("transcribes audio using the shared OpenAI key for browser and machine callers", async () => {
  const openAi = openAiAnswers(() => Response.json({ text: "  hello mobile web  " }));

  const browserRes = await callVoice({
    body: wavFormData(new Uint8Array([82, 73, 70, 70]), {
      language: "en",
      keywords: ["Dockyard", "T3 Code", "bad<tag>"],
    }),
    by: "browser-session-cookie",
  });
  expect({ status: browserRes.status, body: JSON.parse(browserRes.text) }).toEqual({
    status: 200,
    body: { text: "hello mobile web" },
  });

  const [url, init] = openAi.mock.calls[0]!;
  expect(url).toBe(DOCKYARD_VOICE_OPENAI_URL);
  expect(new Headers(init!.headers).get("Authorization")).toBe(`Bearer ${KEY}`);
  const sentForm = init!.body as FormData;
  expect(sentForm.get("model")).toBe(DOCKYARD_VOICE_OPENAI_MODEL);
  expect(sentForm.get("languages[]")).toBe("en");
  expect(sentForm.getAll("keywords[]")).toEqual(["Dockyard", "T3 Code"]);
  expect(sentForm.get("file")).toBeInstanceOf(Blob);

  const machineRes = await callVoice({
    body: wavFormData(),
    by: "machine-proxy",
  });
  expect({ status: machineRes.status, body: JSON.parse(machineRes.text) }).toEqual({
    status: 200,
    body: { text: "hello mobile web" },
  });
});

it("rejects empty or oversized audio without calling OpenAI", async () => {
  const openAi = openAiAnswers(() => Response.json({ text: "nope" }));

  const emptyRes = await callVoice({
    body: wavFormData(new Uint8Array(0)),
  });
  expect({ status: emptyRes.status, reason: JSON.parse(emptyRes.text).reason }).toEqual({
    status: 400,
    reason: "invalid-audio",
  });

  const hugeRes = await callVoice({
    body: wavFormData(new Uint8Array(DOCKYARD_VOICE_MAX_AUDIO_BYTES + 1)),
  });
  expect({ status: hugeRes.status, reason: JSON.parse(hugeRes.text).reason }).toEqual({
    status: 413,
    reason: "too-large",
  });

  expect(openAi).not.toHaveBeenCalled();
});

it("never leaks the OpenAI key on upstream failure and reports missing-key cleanly", async () => {
  openAiAnswers(() => new Response(`Incorrect API key provided: ${KEY}`, { status: 401 }));
  const refused = await callVoice({ body: wavFormData() });
  expect(refused.status).toBe(502);
  expect(JSON.parse(refused.text).reason).toBe("rejected-key");
  expect(refused.text).not.toContain(KEY);

  const absent = await callVoice({ body: wavFormData(), key: "" });
  expect({ status: absent.status, reason: JSON.parse(absent.text).reason }).toEqual({
    status: 503,
    reason: "missing-key",
  });
});

it("mints a transcription-only realtime client secret for browser and machine callers", async () => {
  const openAi = openAiAnswers(() =>
    Response.json({
      value: "ek_live_secret_123",
      expires_at: 1_900_000_000,
    }),
  );

  const browserRes = await callVoice({
    path: DOCKYARD_VOICE_SESSION_PATH,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      language: "en",
      keywords: ["Dockyard", "T3 Code", "bad<tag>"],
    }),
    by: "browser-session-cookie",
  });
  expect({ status: browserRes.status, body: JSON.parse(browserRes.text) }).toEqual({
    status: 200,
    body: {
      clientSecret: "ek_live_secret_123",
      expiresAt: 1_900_000_000,
      model: DOCKYARD_VOICE_REALTIME_MODEL,
      sampleRate: DOCKYARD_VOICE_REALTIME_SAMPLE_RATE,
    },
  });

  const [url, init] = openAi.mock.calls[0]!;
  expect(url).toBe(DOCKYARD_VOICE_REALTIME_CLIENT_SECRETS_URL);
  const headers = new Headers(init!.headers);
  expect(headers.get("Authorization")).toBe(`Bearer ${KEY}`);
  expect(headers.get("OpenAI-Safety-Identifier")).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.parse(String(init!.body))).toEqual({
    expires_after: { anchor: "created_at", seconds: 120 },
    session: {
      type: "transcription",
      audio: {
        input: {
          format: { type: "audio/pcm", rate: DOCKYARD_VOICE_REALTIME_SAMPLE_RATE },
          transcription: {
            model: DOCKYARD_VOICE_REALTIME_MODEL,
            languages: [{ code: "en" }],
            keywords: ["Dockyard", "T3 Code"],
          },
          turn_detection: null,
        },
      },
    },
  });

  const machineRes = await callVoice({
    path: DOCKYARD_VOICE_SESSION_PATH,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    by: "machine-proxy",
  });
  expect(machineRes.status).toBe(200);
});

it("redacts the OpenAI key and handles missing key on realtime session minting", async () => {
  openAiAnswers(() => new Response(`Invalid key ${KEY}`, { status: 401 }));
  const refused = await callVoice({
    path: DOCKYARD_VOICE_SESSION_PATH,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  expect(refused.status).toBe(502);
  expect(JSON.parse(refused.text).reason).toBe("rejected-key");
  expect(refused.text).not.toContain(KEY);

  const absent = await callVoice({
    path: DOCKYARD_VOICE_SESSION_PATH,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    key: "",
  });
  expect({ status: absent.status, reason: JSON.parse(absent.text).reason }).toEqual({
    status: 503,
    reason: "missing-key",
  });
});

it("rejects malformed or oversized realtime session requests without calling OpenAI", async () => {
  const openAi = openAiAnswers(() => Response.json({ value: "ek_should_not_mint" }));

  const badJson = await callVoice({
    path: DOCKYARD_VOICE_SESSION_PATH,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{not json",
  });
  expect(badJson.status).toBe(400);

  const badTypes = await callVoice({
    path: DOCKYARD_VOICE_SESSION_PATH,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ keywords: 123 }),
  });
  expect(badTypes.status).toBe(400);

  const oversized = await callVoice({
    path: DOCKYARD_VOICE_SESSION_PATH,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language: "en", keywords: ["x".repeat(20_000)] }),
  });
  expect(oversized.status).toBe(413);

  expect(openAi).not.toHaveBeenCalled();
});

it("never logs ephemeral client secrets when upstream session decode fails", async () => {
  const leakedSecret = "ek_never_log_this_secret";
  openAiAnswers(() => Response.json({ value: leakedSecret, expires_at: "not-a-number" }));
  const errorLogSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  const res = await callVoice({
    path: DOCKYARD_VOICE_SESSION_PATH,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  expect(res.status).toBe(502);
  expect(res.text).not.toContain(leakedSecret);
  expect(res.text).not.toContain(KEY);
  const logged = errorLogSpy.mock.calls.flat().map(String).join("\n");
  expect(logged).not.toContain(leakedSecret);
  expect(logged).not.toContain(KEY);
});
