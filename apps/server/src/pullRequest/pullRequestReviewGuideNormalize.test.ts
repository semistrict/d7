import { describe, expect, it } from "vite-plus/test";
import type {
  ReviewGuideGeneratedStop,
  ReviewGuideGenerationResult,
} from "@t3tools/provider-core/server/textGeneration";

import {
  matchDistinctLines,
  normalizeReviewGuide,
  parseReviewGuideChange,
  splitFileLines,
  type ReviewGuideFileContents,
} from "./pullRequestReviewGuideNormalize.ts";

const patch = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -9,0 +10,5 @@ export const x = 1;",
  "+added",
  "@@ -30 +34,0 @@ function y() {",
  "-removed",
  "@@ -35,0 +40,20 @@",
  "+added",
  "diff --git a/src/gone.ts b/src/gone.ts",
  "deleted file mode 100644",
  "--- a/src/gone.ts",
  "+++ /dev/null",
  "@@ -1,20 +0,0 @@",
  "-removed",
  "diff --git a/docs/readme.md b/docs/readme.md",
  "--- a/docs/readme.md",
  "+++ b/docs/readme.md",
  "@@ -2,0 +3 @@",
  "+added",
  "",
].join("\n");
const change = parseReviewGuideChange("src/a.ts\0src/gone.ts\0docs/readme.md\0", patch);

const numberedLines = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix} line ${index + 1}`).join("\n") + "\n";

const fileContents: ReadonlyMap<string, ReviewGuideFileContents> = new Map([
  ["src/a.ts", { new: numberedLines("a", 85), old: numberedLines("old-a", 40) }],
  ["src/gone.ts", { old: numberedLines("gone", 20) }],
  ["docs/readme.md", { new: numberedLines("doc", 5) }],
]);

const stop = (overrides: Partial<ReviewGuideGeneratedStop>): ReviewGuideGeneratedStop => ({
  title: "Stop",
  summary: "",
  attention: null,
  excerpts: [],
  files: [],
  notes: [],
  questions: [],
  ...overrides,
});

const guide = (overrides: Partial<ReviewGuideGenerationResult>): ReviewGuideGenerationResult => ({
  stops: [],
  ...overrides,
});

const excerpt = (
  path: string,
  startMatch: string,
  endMatch: string,
  side: "new" | "old" = "new",
) => ({
  path,
  side,
  startMatch,
  endMatch,
  caption: "",
});

describe("parseReviewGuideChange", () => {
  it("reads each side's hunks, keying a deleted file by its old path", () => {
    expect(change.files).toEqual(["src/a.ts", "src/gone.ts", "docs/readme.md"]);
    expect(change.hunks.get("src/a.ts")).toEqual({
      new: [
        { start: 10, end: 14 },
        { start: 40, end: 59 },
      ],
      old: [{ start: 30, end: 30 }],
    });
    expect(change.hunks.get("src/gone.ts")).toEqual({ new: [], old: [{ start: 1, end: 20 }] });
    expect(change.hunks.get("docs/readme.md")).toEqual({ new: [{ start: 3, end: 3 }], old: [] });
  });

  it("tracks old paths for renamed files", () => {
    const renamed = parseReviewGuideChange(
      "src/new-name.ts\0",
      [
        "diff --git a/src/old-name.ts b/src/new-name.ts",
        "similarity index 80%",
        "rename from src/old-name.ts",
        "rename to src/new-name.ts",
        "--- a/src/old-name.ts",
        "+++ b/src/new-name.ts",
        "@@ -4,2 +4,2 @@",
        "-old",
        "+new",
        "",
      ].join("\n"),
    );
    expect(renamed.oldPaths.get("src/new-name.ts")).toBe("src/old-name.ts");
  });

  it("reads a CRLF patch the same as an LF one", () => {
    const crlf = parseReviewGuideChange("", patch.replaceAll("\n", "\r\n"));
    expect(crlf.hunks).toEqual(change.hunks);
  });
});

describe("matchDistinctLines", () => {
  const fileLines = [
    "export function first() {",
    "  return null;",
    "}",
    "export function second() {",
    "  return null;",
    "}",
    "  const uniqueTabbed = true;",
    "foo",
    "foo",
    "foo",
  ];

  it("matches a unique single or multi-line segment", () => {
    expect(matchDistinctLines(fileLines, "export function second() {")).toEqual({
      kind: "matched",
      startLine: 4,
      endLine: 4,
    });
    expect(matchDistinctLines(fileLines, "export function second() {\n  return null;\n}")).toEqual({
      kind: "matched",
      startLine: 4,
      endLine: 6,
    });
  });

  it("rejects lines that match more than once in the file", () => {
    expect(matchDistinctLines(fileLines, "  return null;")).toEqual({
      kind: "ambiguous",
      matchCount: 2,
    });
    expect(matchDistinctLines(fileLines, "  return null;\n}")).toEqual({
      kind: "ambiguous",
      matchCount: 2,
    });
    // Overlapping duplicate blocks must also be detected.
    expect(matchDistinctLines(fileLines, "foo\nfoo")).toEqual({
      kind: "ambiguous",
      matchCount: 2,
    });
  });

  it("falls back to trimmed line matching only when unique in the file", () => {
    expect(matchDistinctLines(fileLines, "const uniqueTabbed = true;")).toEqual({
      kind: "matched",
      startLine: 7,
      endLine: 7,
    });
    expect(matchDistinctLines(fileLines, "return null;")).toEqual({
      kind: "ambiguous",
      matchCount: 2,
    });
  });

  it("rejects missing, empty, or whitespace-only matches", () => {
    expect(matchDistinctLines(fileLines, "")).toEqual({ kind: "not-found" });
    expect(matchDistinctLines(fileLines, "   \n  ")).toEqual({ kind: "not-found" });
    expect(matchDistinctLines(fileLines, "does not exist")).toEqual({ kind: "not-found" });
  });

  it("preserves bare carriage returns so line numbers stay aligned with Git", () => {
    const lines = splitFileLines("one\rpart\ntwo\nthree\n");
    expect(lines).toEqual(["one\rpart", "two", "three"]);
    expect(matchDistinctLines(lines, "two")).toEqual({
      kind: "matched",
      startLine: 2,
      endLine: 2,
    });
  });
});

describe("normalizeReviewGuide", () => {
  it("resolves distinct match lines, clamps to changed hunks, merges touching ones, and caps length", () => {
    const result = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              excerpt("src/a.ts", "a line 5", "a line 12"),
              excerpt("src/a.ts", "a line 13", "a line 14"),
              excerpt("src/a.ts", "a line 38", "a line 80"),
              excerpt("src/a.ts", "a line 20", "a line 25"),
              excerpt("src/gone.ts", "gone line 2", "gone line 8", "old"),
            ],
            files: [{ path: "docs/readme.md", note: "" }],
          }),
        ],
      }),
      change,
      fileContents,
    );
    expect(result.rejectedMatches).toEqual([]);
    expect(result.stops[0]?.excerpts).toEqual([
      { path: "src/a.ts", side: "new", start: 10, end: 14, caption: "" },
      { path: "src/a.ts", side: "new", start: 40, end: 59, caption: "" },
      { path: "src/gone.ts", side: "old", start: 2, end: 8, caption: "" },
    ]);
    expect(result.stops[0]?.files).toEqual([{ path: "docs/readme.md" }]);
    expect(result.stops).toHaveLength(1);
  });

  it("enforces distinct matches for excerpts and notes, rejecting ambiguous, missing, or reversed ranges", () => {
    const duplicatePatch = [
      "diff --git a/src/dup.ts b/src/dup.ts",
      "--- a/src/dup.ts",
      "+++ b/src/dup.ts",
      "@@ -1,0 +1,10 @@",
      "+added",
      "",
    ].join("\n");
    const duplicateChange = parseReviewGuideChange("src/dup.ts\0", duplicatePatch);
    const duplicateContents: ReadonlyMap<string, ReviewGuideFileContents> = new Map([
      [
        "src/dup.ts",
        {
          new: [
            "export function alpha() {",
            "  const shared = 1;",
            "  return shared;",
            "}",
            "export function beta() {",
            "  const shared = 1;",
            "  return shared + 1;",
            "}",
            "export const tail = true;",
            "export const done = true;",
            "",
          ].join("\n"),
        },
      ],
    ]);

    const result = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              // Ambiguous endMatch ("}") must be rejected.
              excerpt("src/dup.ts", "export function alpha() {", "}"),
              // Ambiguous startMatch ("  const shared = 1;") must be rejected.
              excerpt("src/dup.ts", "  const shared = 1;", "  return shared;"),
              // Reversed startMatch / endMatch must be rejected.
              excerpt("src/dup.ts", "export const done = true;", "export const tail = true;"),
              // Distinct multi-line startMatch and endMatch resolve cleanly.
              excerpt(
                "src/dup.ts",
                "export function beta() {\n  const shared = 1;",
                "  return shared + 1;\n}",
              ),
            ],
            notes: [
              {
                path: "src/dup.ts",
                side: "new",
                lineMatch: "  const shared = 1;",
                title: "Ambiguous note",
                body: "Should be dropped because the line occurs twice.",
              },
              {
                path: "src/dup.ts",
                side: "new",
                lineMatch: "  const shared = 1;\n  return shared + 1;",
                title: "Disambiguated note",
                body: "Anchored to line 6 via the following line.",
              },
              {
                path: "src/dup.ts",
                side: "new",
                lineMatch: "export function alpha() {",
                title: "Outside excerpt",
                body: "Line 1 is not inside the surviving excerpt.",
              },
            ],
          }),
        ],
      }),
      duplicateChange,
      duplicateContents,
    );

    expect(result.stops[0]?.excerpts).toEqual([
      { path: "src/dup.ts", side: "new", start: 5, end: 8, caption: "" },
    ]);
    expect(result.stops[0]?.notes).toEqual([
      {
        path: "src/dup.ts",
        side: "new",
        line: 6,
        title: "Disambiguated note",
        body: "Anchored to line 6 via the following line.",
      },
    ]);
    expect(result.rejectedMatches).toEqual([
      {
        path: "src/dup.ts",
        side: "new",
        field: "endMatch",
        reason: "ambiguous",
        matchCount: 2,
      },
      {
        path: "src/dup.ts",
        side: "new",
        field: "startMatch",
        reason: "ambiguous",
        matchCount: 2,
      },
      {
        path: "src/dup.ts",
        side: "new",
        field: "range",
        reason: "reversed",
      },
      {
        path: "src/dup.ts",
        side: "new",
        field: "lineMatch",
        reason: "ambiguous",
        matchCount: 2,
      },
      {
        path: "src/dup.ts",
        side: "new",
        field: "lineMatch",
        reason: "not-found",
      },
    ]);
  });

  it("supports identical startMatch and endMatch for single-line or short segments and anchors notes when preceding context is clamped", () => {
    const narrowPatch = [
      "diff --git a/src/narrow.ts b/src/narrow.ts",
      "--- a/src/narrow.ts",
      "+++ b/src/narrow.ts",
      "@@ -3 +3 @@",
      "-  return oldVal;",
      "+  return newVal;",
      "",
    ].join("\n");
    const narrowChange = parseReviewGuideChange("src/narrow.ts\0", narrowPatch);
    const narrowContents: ReadonlyMap<string, ReviewGuideFileContents> = new Map([
      [
        "src/narrow.ts",
        {
          new: [
            "export function first() {",
            "  const tag = 'a';",
            "  return newVal;",
            "}",
            "export function second() {",
            "  return newVal;",
            "}",
            "",
          ].join("\n"),
        },
      ],
    ]);

    const result = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              excerpt(
                "src/narrow.ts",
                "  const tag = 'a';\n  return newVal;",
                "  const tag = 'a';\n  return newVal;",
              ),
            ],
            notes: [
              {
                path: "src/narrow.ts",
                side: "new",
                lineMatch: "  const tag = 'a';\n  return newVal;",
                title: "Clamped context anchor",
                body: "Line 2 is clamped out; line 3 is inside the excerpt.",
              },
            ],
          }),
        ],
      }),
      narrowChange,
      narrowContents,
    );

    expect(result.rejectedMatches).toEqual([]);
    expect(result.stops[0]?.excerpts).toEqual([
      { path: "src/narrow.ts", side: "new", start: 3, end: 3, caption: "" },
    ]);
    expect(result.stops[0]?.notes).toEqual([
      {
        path: "src/narrow.ts",
        side: "new",
        line: 3,
        title: "Clamped context anchor",
        body: "Line 2 is clamped out; line 3 is inside the excerpt.",
      },
    ]);
  });

  it("anchors notes strictly on their declared side when both sides are excerpted", () => {
    const dualPatch = [
      "diff --git a/src/dual.ts b/src/dual.ts",
      "--- a/src/dual.ts",
      "+++ b/src/dual.ts",
      "@@ -1,1 +1,2 @@",
      "-  work();",
      "+init();",
      "+work();",
      "",
    ].join("\n");
    const dualChange = parseReviewGuideChange("src/dual.ts\0", dualPatch);
    const dualContents: ReadonlyMap<string, ReviewGuideFileContents> = new Map([
      ["src/dual.ts", { old: "  work();\n", new: "init();\nwork();\n" }],
    ]);

    const result = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            excerpts: [
              excerpt("src/dual.ts", "  work();", "  work();", "old"),
              excerpt("src/dual.ts", "init();", "work();", "new"),
            ],
            notes: [
              {
                path: "src/dual.ts",
                side: "new",
                lineMatch: "work();",
                title: "New side call",
                body: "Resolves on new line 2 rather than trimmed old line 1.",
              },
            ],
          }),
        ],
      }),
      dualChange,
      dualContents,
    );

    expect(result.rejectedMatches).toEqual([]);
    expect(result.stops[0]?.notes).toEqual([
      {
        path: "src/dual.ts",
        side: "new",
        line: 2,
        title: "New side call",
        body: "Resolves on new line 2 rather than trimmed old line 1.",
      },
    ]);
  });

  it("keeps one row per file, taking the first note a repeat offers", () => {
    const result = normalizeReviewGuide(
      guide({
        stops: [
          stop({
            files: [
              { path: "docs/readme.md", note: " " },
              { path: "src/gone.ts", note: "" },
              { path: "docs/readme.md", note: "Explains the flag" },
              { path: "docs/readme.md", note: "Later note" },
            ],
          }),
          stop({ title: "Again", files: [{ path: "docs/readme.md", note: "" }] }),
        ],
      }),
      change,
      fileContents,
    );
    expect(result.stops.map((s) => s.files)).toEqual([
      [{ path: "docs/readme.md", note: "Explains the flag" }, { path: "src/gone.ts" }],
      [],
      [{ path: "src/a.ts" }],
    ]);
  });

  it("puts changed files the tour left out into a closing stop", () => {
    const result = normalizeReviewGuide(
      guide({ stops: [stop({ excerpts: [excerpt("src/a.ts", "a line 10", "a line 12")] })] }),
      change,
      fileContents,
    );
    expect(result.stops.at(-1)).toMatchObject({
      title: "Other files",
      files: [{ path: "src/gone.ts" }, { path: "docs/readme.md" }],
    });
  });
});
