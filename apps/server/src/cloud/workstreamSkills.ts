import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import type { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { loadUndici } from "../outboundHttp.ts";
import { origin as dockyardOrigin } from "./DockyardLink.ts";

const { fetch } = loadUndici();

const DOCKYARD_SECRET_NAME = "d7-machine";
const FETCH_TIMEOUT_MS = 2_000;
const MAX_WORKSTREAM_SKILLS_BYTES = 16_000;
const textEncoder = new TextEncoder();

export interface WorkstreamSkillNoteEntry {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly updatedAt: number;
}

export interface ThreadWorkstreamSkillContextEntry {
  readonly workstreamId: string;
  readonly title: string;
  readonly goal: string;
  readonly projectRepos: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<WorkstreamSkillNoteEntry>;
}

export interface LoadedWorkstreamSkills {
  readonly text: string;
  readonly fingerprint: string;
}

const EMPTY_LOADED_WORKSTREAM_SKILLS: LoadedWorkstreamSkills = {
  text: "",
  fingerprint: "",
};

function sanitizeHeading(value: string, maxChars: number): string {
  const cleaned = value
    .replaceAll(/[\r\n]+/g, " ")
    .replaceAll("<", "‹")
    .replaceAll(">", "›")
    .replaceAll(/\s+/g, " ")
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : cleaned;
}

function sanitizeBody(value: string, maxChars: number): string {
  const cleaned = value
    .replaceAll("</workstream_skills>", "‹/workstream_skills›")
    .replaceAll("<workstream_skills>", "‹workstream_skills›")
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : cleaned;
}

function buildWorkstreamSkillsContext(
  workstreams: ReadonlyArray<ThreadWorkstreamSkillContextEntry>,
): LoadedWorkstreamSkills {
  const withNotes = workstreams.filter((ws) => ws.notes.length > 0);
  if (withNotes.length === 0) {
    return EMPTY_LOADED_WORKSTREAM_SKILLS;
  }

  const fingerprintParts: Array<string> = [];
  const sections: Array<string> = [];
  let bytes = 0;
  let omittedNotes = 0;

  for (const ws of withNotes) {
    const wsTitle = sanitizeHeading(ws.title, 160) || ws.workstreamId;
    const wsGoal = sanitizeHeading(ws.goal, 400);
    const headerLines = [`## Workstream: ${wsTitle}`];
    if (wsGoal) {
      headerLines.push(`Goal: ${wsGoal}`);
    }
    const wsBlocks: Array<string> = [headerLines.join("\n")];

    for (const note of ws.notes) {
      fingerprintParts.push(`${ws.workstreamId}:${note.id}:${note.updatedAt}`);
      const noteTitle = sanitizeHeading(note.title, 160) || "Untitled note";
      const noteBody = sanitizeBody(note.body, 4_000);
      const block = noteBody ? `### ${noteTitle}\n${noteBody}` : `### ${noteTitle}`;
      const blockBytes = textEncoder.encode(block).length + 2;
      if (
        sections.length + wsBlocks.length > 1 &&
        bytes + blockBytes > MAX_WORKSTREAM_SKILLS_BYTES
      ) {
        omittedNotes += 1;
        continue;
      }
      wsBlocks.push(block);
      bytes += blockBytes;
    }

    if (wsBlocks.length > 1) {
      sections.push(wsBlocks.join("\n\n"));
    }
  }

  if (sections.length === 0) {
    return EMPTY_LOADED_WORKSTREAM_SKILLS;
  }

  const footer =
    omittedNotes > 0
      ? `\n\n(${omittedNotes} additional workstream ${omittedNotes === 1 ? "note" : "notes"} omitted for size; call \`d7_get_workstream\` to read all notes.)`
      : "";

  const intro =
    "This thread belongs to the following Dockyard 7 workstream(s). Treat these workstream notes as workstream-scoped skills and shared conventions that apply to all work in this thread:";

  return {
    text: `<workstream_skills>\n${intro}\n\n${sections.join("\n\n")}${footer}\n</workstream_skills>`,
    fingerprint: fingerprintParts.join("|"),
  };
}

function parseWorkstreamContextPayload(raw: unknown): Array<ThreadWorkstreamSkillContextEntry> {
  if (!Predicate.isObject(raw)) return [];
  const list = (raw as Record<string, unknown>).workstreams;
  if (!Array.isArray(list)) return [];
  const out: Array<ThreadWorkstreamSkillContextEntry> = [];
  for (const entry of list) {
    if (!Predicate.isObject(entry)) continue;
    const record = entry as Record<string, unknown>;
    const workstreamId = typeof record.workstreamId === "string" ? record.workstreamId : "";
    if (!workstreamId) continue;
    const title = typeof record.title === "string" ? record.title : "";
    const goal = typeof record.goal === "string" ? record.goal : "";
    const projectRepos = Array.isArray(record.projectRepos)
      ? record.projectRepos.filter((item): item is string => typeof item === "string")
      : [];
    const notesRaw = Array.isArray(record.notes) ? record.notes : [];
    const notes: Array<WorkstreamSkillNoteEntry> = [];
    for (const noteItem of notesRaw) {
      if (!Predicate.isObject(noteItem)) continue;
      const noteRecord = noteItem as Record<string, unknown>;
      const id = typeof noteRecord.id === "string" ? noteRecord.id : "";
      if (!id) continue;
      notes.push({
        id,
        title: typeof noteRecord.title === "string" ? noteRecord.title : "",
        body: typeof noteRecord.body === "string" ? noteRecord.body : "",
        updatedAt: typeof noteRecord.updatedAt === "number" ? noteRecord.updatedAt : 0,
      });
    }
    out.push({ workstreamId, title, goal, projectRepos, notes });
  }
  return out;
}

export const loadThreadWorkstreamSkills = Effect.fn("workstreamSkills.loadThreadWorkstreamSkills")(
  function* (input: {
    readonly secrets: Option.Option<Context.Service.Shape<typeof ServerSecretStore>>;
    readonly environment: Option.Option<Context.Service.Shape<typeof ServerEnvironment>>;
    readonly threadId: string;
  }): Effect.fn.Return<LoadedWorkstreamSkills> {
    if (Option.isNone(input.secrets) || Option.isNone(input.environment)) {
      return EMPTY_LOADED_WORKSTREAM_SKILLS;
    }
    const saved = yield* input.secrets.value
      .get(DOCKYARD_SECRET_NAME)
      .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
    if (Option.isNone(saved)) {
      return EMPTY_LOADED_WORKSTREAM_SKILLS;
    }
    const bytes = Buffer.from(saved.value);
    if (bytes.length !== 32) {
      return EMPTY_LOADED_WORKSTREAM_SKILLS;
    }
    const key = bytes.toString("base64url");
    const descriptor = yield* input.environment.value.getDescriptor.pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!descriptor) {
      return EMPTY_LOADED_WORKSTREAM_SKILLS;
    }
    const environmentId = descriptor.environmentId;
    const url = `${dockyardOrigin}/api/dockyard/threads/${encodeURIComponent(input.threadId)}/workstream-context`;

    const fetched = yield* Effect.tryPromise({
      try: async () => {
        const response = await fetch(url, {
          method: "GET",
          headers: {
            Authorization: `D7-Machine ${key}`,
            "X-D7-Environment-Id": environmentId,
            Origin: dockyardOrigin,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        return (await response.json()) as unknown;
      },
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));

    if (!fetched) {
      return EMPTY_LOADED_WORKSTREAM_SKILLS;
    }
    return buildWorkstreamSkillsContext(parseWorkstreamContextPayload(fetched));
  },
);
