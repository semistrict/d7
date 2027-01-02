import * as Schema from "effect/Schema";

import type { Action } from "./action.ts";
import { actions } from "./api.ts";
import { collections, kinds, type Method } from "./objects.ts";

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

function methodText(
  name: string,
  method: Method,
  named: NamedTypes,
  self: Readonly<Record<string, string>> = {},
): string {
  const action = actions.get(method.action)!;
  const { properties = {}, required = [] } = inputJsonSchema(action);
  const args = method.args ?? [];
  const taken = [method.self ?? self, method.fixed ?? {}].flatMap(Object.keys);
  const left = (method.options ?? Object.keys(properties)).filter(
    (field) => !taken.includes(field) && !args.some((argument) => argument.field === field),
  );
  const given = args.map(
    ({ field, name: label = field, type }) =>
      `${label}: ${type ?? typeText(properties[field]!, named)}`,
  );
  if (left.length > 0) {
    const options = Object.fromEntries(left.map((field) => [field, properties[field]!]));
    given.push(
      `options${left.some((field) => required.includes(field)) ? "" : "?"}: ${objectText({ properties: options, required }, named)}`,
    );
  }
  const doc = method.doc ?? action.doc;
  return `${doc ? `  // ${doc}\n` : ""}  ${name}(${given.join(", ")}): Promise<${method.returns ?? action.returns}>;`;
}

interface Section {
  /** The kind of object in the collection. */
  readonly kind?: string;
  /** Its fields, less those no one filters or reports by. */
  readonly fields?: string;
  /** Other types the section uses. */
  readonly types?: string;
  /**
   * Only named in the tool, so agents read how it is called first. The tool stays in a thread's
   * context from the first use on, and most uses are of workstreams.
   */
  readonly readFirst?: true;
}

const SECTIONS: Readonly<Record<string, Section>> = {
  workstreams: {
    kind: "workstream",
    fields: `id: string; title: string; goal: string; status: WorkstreamStatus; projectRepos?: string[]; participantUserIds: string[]; participantTeamIds: string[]; taskCount: number; doneTaskCount: number; readyTaskCount: number; failingCheckCount: number; threadCount: number; coordinator?: { threadId: string | null; ownerDisplayName: string | null } | null; persistentAgent?: { slug: string; description: string } | null; createdAt: number /* epoch ms, like all times */; updatedAt: number;`,
    types: `type WorkstreamDetail = Workstream & { items: Item[]; threads: Thread[] };
type Thread = { threadId: string; title: string; branch: string | null; ownerDisplayName?: string | null; report?: { status: "working" | "needs-user" | "idle" | "failed" | "settled" | "archived" | "moved" | "deleted"; finishedAt: number | null; recap: { done: string | null; next: string | null; blocked: string | null; needsUser: string | null } | null; pullRequests: { url: string; title: string | null; state: "open" | "closed" | "merged" | null; isDraft: boolean; checks: "passing" | "failing" | "pending" | null; review: string | null }[] } | null };`,
  },
  tasks: {
    kind: "item",
    fields: `id: string; workstreamId: string; kind: "task" | "check" | "note"; title: string; body: string; status: TaskStatus | CheckStatus | null; priority?: Priority | null; tags?: string[]; projectRepos?: string[]; prompt?: string | null; filingState?: "pending" /* a suggestion counting down */ | "filed"; schedule?: { state: "none" | "waiting" | "scheduled" | "ready" | "paused"; dueAt: number | null; dependsOnTaskId: string | null; snoozedUntil: number | null } | null; claimedBy?: { userId: string; displayName: string; linkedThreadId: string | null } | null; links?: { relation: "blocks" | "blocked_by" | "related" | "mentions" | "mentioned_by"; taskId: string; title: string; done: boolean }[]; author: { userId: string; displayName: string }; outcomeSummary?: string | null; completedAt?: number | null; createdAt: number; updatedAt: number;`,
  },
  members: {},
  projects: {
    kind: "project",
    readFirst: true,
    fields: `id: string; title: string; description: string; repoFullName: string | null; remoteUrl: string | null; defaultBranch: string | null; archivedAt: number | null; checkouts: object[];`,
  },
  memories: {
    kind: "memory",
    readFirst: true,
    fields: `id: string; slug: string; summary: string; body: string; rationale: string; scope: MemoryScope; projectId: string | null; targetUserId: string | null; whenFiles: string[]; archivedAt: number | null;`,
  },
  reviews: {
    kind: "review",
    readFirst: true,
    fields: `id: string; title: string; state: string; repo?: string; branch?: string; base?: string; head?: string; workstreamId?: string; implementerThreadId?: string; userGuidance?: string /* length-limited (<= 32 KB) summary of how the user guided the task */; userGuidanceTruncated?: boolean /* true if userGuidance was cut off; use t3_thread_read on implementerThreadId for full messages */; counts: { important: number; preExisting: number; nits: number; deviations?: number; open: number; accepted: number }; reviewers: { id: number; model?: string; state: string; summary?: string }[]; findings: Finding[];`,
    types: `type Finding = { id: number; kind?: "code" | "deviation" /* "deviation" when the model deviated from, creatively interpreted, or went outside user requirements */; title: string; summary?: string; failureScenario?: string; severity: "important" | "pre_existing" | "nit"; verdict?: string; decision: "open" | "accepted" | "dismissed" | "wont_fix" | "deferred" | "fixed" | "invalid"; locations: { path: string; startLine?: number; endLine?: number; excerpt?: string }[] };
type Reviewed = Review & { warning?: string };`,
  },
};

const shared: NamedTypes = new Map();
const sections = Object.entries(collections).map(([name, methods]) => {
  const { kind: kindName, fields, types, readFirst } = SECTIONS[name]!;
  const kind = kindName === undefined ? undefined : kinds[kindName];
  const named: NamedTypes = readFirst ? new Map() : shared;
  const signatures = (of: Readonly<Record<string, Method>>) =>
    Object.entries(of).map(([key, method]) => methodText(key, method, named, kind?.self));
  const objects = [
    ...(kind
      ? [`interface ${kind.type} {\n  ${fields}\n${signatures(kind.methods).join("\n")}\n}`]
      : []),
    ...(types === undefined ? [] : [types]),
  ];
  const collection = `${name}: {\n${Object.entries(methods)
    .map(([key, method]) => methodText(key, method, named))
    .join("\n")}\n};`;
  const names = `${name}: { ${Object.keys(methods).join(", ")} };${
    kind ? ` // ${kind.type}: ${Object.keys(kind.methods).join(", ")}` : ""
  }`;
  return { name, objects, collection, names, named, readFirst: readFirst === true };
});
const typesText = (named: NamedTypes) =>
  [...named].map(([name, type]) => `type ${name} = ${type};`);

const listed = sections.filter(({ readFirst }) => !readFirst);
const namedOnly = sections.filter(({ readFirst }) => readFirst);

/** The declaration in parts, which code reads as `d7.api`: one for each collection. */
export const declarationParts: Readonly<Record<string, string>> = {
  types: typesText(shared).join("\n"),
  ...Object.fromEntries(
    sections.map(({ name, objects, collection, named, readFirst }) => [
      name,
      [...(readFirst ? typesText(named) : []), ...objects, collection].join("\n"),
    ]),
  ),
};

/** The API as TypeScript, generated from the schemas its calls are checked with. */
export const declaration = [
  ...typesText(shared),
  ...listed.flatMap(({ objects }) => objects),
  "declare const d7: {",
  "me: { userId: string; login: string; threadId: string | null; environmentId: string | null };",
  ...listed.map(({ collection }) => collection),
  "// Return d7.api.<name> to read how these are called:",
  ...namedOnly.map(({ names }) => names),
  "};",
].join("\n");
