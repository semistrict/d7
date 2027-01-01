import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  MAX_WORKSTREAM_TASK_PROJECT_REPOS,
  MAX_WORKSTREAM_TASK_TAGS,
  WORKSTREAM_TASK_PRIORITIES,
} from "@t3tools/contracts/workstreams";
import * as Schema from "effect/Schema";

export const Id = TrimmedNonEmptyString;
export const Flag = Schema.Boolean;
export const Title = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
export const text = (maxLength: number) => Schema.String.check(Schema.isMaxLength(maxLength));
export const filled = (maxLength: number) =>
  TrimmedNonEmptyString.check(Schema.isMaxLength(maxLength));
export const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const list = <S extends Schema.Top>(item: S, max: number) =>
  Schema.Array(item).check(Schema.isMaxLength(max));
export const filledList = <S extends Schema.Top>(item: S, max: number) =>
  Schema.Array(item).check(Schema.isMinLength(1), Schema.isMaxLength(max));

/** An optional field. */
export const opt = Schema.optional;
/** A description an agent sees as a comment on the field. */
export const note = <S extends Schema.Top>(schema: S, description: string) =>
  schema.annotate({ description });

/** A schema agents see by this name, declared once beside the records. */
export const named = <S extends Schema.Top>(title: string, schema: S) => schema.annotate({ title });

export const Priority = named("Priority", Schema.Literals([...WORKSTREAM_TASK_PRIORITIES]));
export const PriorityOrNone = Schema.Union([Priority, Schema.Literal("none")]);
export const Tags = list(TrimmedNonEmptyString, MAX_WORKSTREAM_TASK_TAGS);
export const Repos = note(
  list(TrimmedNonEmptyString, MAX_WORKSTREAM_TASK_PROJECT_REPOS),
  "owner/repo",
);
export const RelevantPaths = note(list(TrimmedNonEmptyString, 20), "path or path:line");
