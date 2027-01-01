import * as Schema from "effect/Schema";

import type { Action } from "./action.ts";
import { api } from "./api.ts";

interface JsonSchema {
  readonly type?: string | ReadonlyArray<string>;
  readonly enum?: ReadonlyArray<unknown>;
  readonly const?: unknown;
  readonly anyOf?: ReadonlyArray<JsonSchema>;
  readonly oneOf?: ReadonlyArray<JsonSchema>;
  readonly allOf?: ReadonlyArray<JsonSchema>;
  readonly items?: JsonSchema | false;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: ReadonlyArray<string>;
  readonly additionalProperties?: JsonSchema | boolean;
  readonly description?: string;
  readonly title?: string;
}

/**
 * Effect writes `X | undefined` as `X | null`, but the schemas refuse null where it is not declared.
 * So an optional field loses one null; one that may also be null keeps the other.
 */
function withoutUndefined(schema: JsonSchema): JsonSchema {
  const { properties, required = [], items, anyOf, ...rest } = schema;
  return {
    ...rest,
    ...(anyOf ? { anyOf: anyOf.map(withoutUndefined) } : {}),
    ...(items ? { items: withoutUndefined(items) } : {}),
    ...(properties
      ? {
          required,
          properties: Object.fromEntries(
            Object.entries(properties).map(([name, field]) => {
              const members = field.anyOf?.map(withoutUndefined);
              if (required.includes(name) || members?.at(-1)?.type !== "null") {
                return [name, withoutUndefined(field)];
              }
              const declared = members.slice(0, -1);
              return [name, declared.length === 1 ? declared[0]! : { anyOf: declared }];
            }),
          ),
        }
      : {}),
  };
}

export function inputJsonSchema(action: Action): JsonSchema & Record<string, unknown> {
  // The type side: trimming a string drops its notes from the encoded side.
  const { schema, definitions } = Schema.toJsonSchemaDocument(Schema.toType(action.input));
  if (Object.keys(definitions).length > 0) {
    throw new Error("An action's input must not use named schemas: agents see it inline.");
  }
  return {
    type: "object",
    properties: {},
    ...withoutUndefined(schema as JsonSchema),
    additionalProperties: false,
  };
}

const unionOf = (members: ReadonlyArray<string>) => [...new Set(members)].join(" | ");

/** Types by name, each declared once. */
type NamedTypes = Map<string, string>;

/** The TypeScript an agent reads for a JSON Schema. Limits stay out: a refusal names them. */
function typeText({ title, ...schema }: JsonSchema, named: NamedTypes): string {
  const text = (part: JsonSchema) => typeText(part, named);
  if (title !== undefined) {
    named.set(title, text(schema));
    return title;
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return unionOf(schema.enum.map((value) => JSON.stringify(value)));
  const members = schema.anyOf ?? schema.oneOf;
  if (members) return unionOf(members.map(text));
  if (Array.isArray(schema.type)) {
    return unionOf((schema.type as ReadonlyArray<string>).map((type) => text({ type })));
  }
  switch (schema.type) {
    case "integer":
      return "number";
    case "array": {
      const item = text(schema.items || {});
      return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
    }
    case "object":
      return schema.properties && Object.keys(schema.properties).length > 0
        ? objectText(schema, named)
        : `Record<string, ${text(
            typeof schema.additionalProperties === "object" ? schema.additionalProperties : {},
          )}>`;
    case undefined:
      return "unknown";
    default:
      return schema.type as string;
  }
}

const descriptionOf = (schema: JsonSchema): string | undefined =>
  schema.description ?? schema.allOf?.find(({ description }) => description)?.description;

function objectText({ properties = {}, required = [] }: JsonSchema, named: NamedTypes): string {
  const fields = Object.entries(properties).map(([name, field]) => {
    const description = descriptionOf(field);
    return `${name}${required.includes(name) ? "" : "?"}: ${typeText(field, named)}${
      description ? ` /* ${description} */` : ""
    }`;
  });
  return `{ ${fields.join("; ")} }`;
}

function methodText(name: string, action: Action, named: NamedTypes): string {
  const schema = inputJsonSchema(action);
  const input =
    Object.keys(schema.properties ?? {}).length === 0
      ? ""
      : `input${schema.required?.length ? "" : "?"}: ${objectText(schema, named)}`;
  return `  // ${action.doc}\n  ${name}(${input}): Promise<${action.returns}>;`;
}

/** What methods return, less the fields no one filters or reports by. */
const WORKSTREAM_RECORDS = `type Workstream = { id: string; title: string; goal: string; status: WorkstreamStatus; projectRepos?: string[]; participantUserIds: string[]; participantTeamIds: string[]; taskCount: number; doneTaskCount: number; readyTaskCount: number; failingCheckCount: number; threadCount: number; coordinator?: { threadId: string | null; ownerDisplayName: string | null } | null; persistentAgent?: { slug: string; description: string } | null; createdAt: number /* epoch ms, like all times */; updatedAt: number };
type Item = { id: string; workstreamId: string; kind: "task" | "check" | "note"; title: string; body: string; status: TaskStatus | CheckStatus | null; priority?: Priority | null; tags?: string[]; projectRepos?: string[]; prompt?: string | null; filingState?: "pending" /* a suggestion counting down */ | "filed"; schedule?: { state: "none" | "waiting" | "scheduled" | "ready" | "paused"; dueAt: number | null; dependsOnTaskId: string | null; snoozedUntil: number | null } | null; claim?: { userId: string; displayName: string; linkedThreadId: string | null } | null; links?: { relation: "blocks" | "blocked_by" | "related" | "mentions" | "mentioned_by"; taskId: string; title: string; done: boolean }[]; author: { userId: string; displayName: string }; outcomeSummary?: string | null; completedAt?: number | null; createdAt: number; updatedAt: number };
type Thread = { threadId: string; title: string; branch: string | null; ownerDisplayName?: string | null; report?: { status: "working" | "needs-user" | "idle" | "failed" | "settled" | "archived" | "moved" | "deleted"; finishedAt: number | null; recap: { done: string | null; next: string | null; blocked: string | null; needsUser: string | null } | null; pullRequests: { url: string; title: string | null; state: "open" | "closed" | "merged" | null; isDraft: boolean; checks: "passing" | "failing" | "pending" | null; review: string | null }[] } | null };
type WorkstreamDetail = { workstream: Workstream; items: Item[]; threads: Thread[] };`;

/**
 * Namespaces whose methods are only named in the tool, with what they return. The tool stays in a
 * thread's context from the first use on, and most uses are of workstreams.
 */
const READ_FIRST: Readonly<Record<string, string>> = {
  projects: `type Project = { id: string; title: string; description: string; repoFullName: string | null; remoteUrl: string | null; defaultBranch: string | null; archivedAt: number | null; checkouts: object[] };`,
  memories: `type Memory = { id: string; slug: string; summary: string; body: string; rationale: string; scope: MemoryScope; projectId: string | null; targetUserId: string | null; whenFiles: string[]; archivedAt: number | null };`,
  reviews: `type Review = { id: string; title: string; state: string; repo?: string; branch?: string; base?: string; head?: string; workstreamId?: string; counts: { important: number; preExisting: number; nits: number; open: number; accepted: number }; reviewers: { id: number; model?: string; state: string; summary?: string }[]; findings: { id: number; title: string; summary?: string; failureScenario?: string; severity: "important" | "pre_existing" | "nit"; verdict?: string; decision: "open" | "accepted" | "dismissed" | "wont_fix" | "deferred" | "fixed" | "invalid"; locations: { path: string; startLine?: number; endLine?: number; excerpt?: string }[] }[] };
type Reviewed = { review: Review; warning?: string };`,
};

const typesText = (named: NamedTypes) =>
  [...named].map(([name, type]) => `type ${name} = ${type};\n`).join("");

const shared: NamedTypes = new Map();
const namespaces = Object.entries(api).map(([namespace, methods]) => {
  const records = READ_FIRST[namespace];
  const named: NamedTypes = records === undefined ? shared : new Map();
  const signatures = Object.fromEntries(
    Object.entries(methods).flatMap(([name, action]) =>
      action.hidden ? [] : [[name, methodText(name, action, named)]],
    ),
  );
  return { namespace, signatures, ownTypes: records && `${typesText(named)}${records}` };
});
const types = `${typesText(shared)}${WORKSTREAM_RECORDS}`;

/** The declaration in parts, which code reads as `d7.api`, by namespace and method. */
export const declarationParts = {
  types,
  ...Object.fromEntries(
    namespaces.map(({ namespace, signatures, ownTypes }) => [
      namespace,
      ownTypes === undefined ? signatures : { types: ownTypes, ...signatures },
    ]),
  ),
};

/** The API as TypeScript, generated from the schemas its calls are checked with. */
export const declaration = `${types}
declare const d7: {
me: { userId: string; login: string; threadId: string | null; environmentId: string | null };
${namespaces
  .flatMap(({ namespace, signatures, ownTypes }) =>
    ownTypes === undefined ? [`${namespace}: {\n${Object.values(signatures).join("\n")}\n};`] : [],
  )
  .join("\n")}
// Return d7.api.<name> to read how these are called:
${namespaces
  .flatMap(({ namespace, signatures, ownTypes }) =>
    ownTypes === undefined ? [] : [`${namespace}: { ${Object.keys(signatures).join(", ")} };`],
  )
  .join("\n")}
};`;
