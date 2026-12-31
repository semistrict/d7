import { describe, expect, it } from "vite-plus/test";

import {
  buildWorkstreamShareUrl,
  collectInlineDockyardReferences,
  collectInlineDockyardReferencesOutsideCodeBlocks,
  dockyardReferencesToPlainText,
  formatWorkstreamMarkdownLink,
  hasInlineDockyardReferenceCandidate,
  parseDockyardEntityId,
  parseWorkstreamLinkHref,
} from "./dockyardReferences.ts";

describe("parseDockyardEntityId", () => {
  it("parses standalone workstream, workstream-item, memory, review, and question ids", () => {
    expect(parseDockyardEntityId("ws_TJ9t4WBwAv8m5De4")).toEqual({
      kind: "workstream",
      id: "ws_TJ9t4WBwAv8m5De4",
    });
    expect(parseDockyardEntityId("  wsi_aB12cD34eF56gH78  ")).toEqual({
      kind: "workstream-item",
      id: "wsi_aB12cD34eF56gH78",
    });
    expect(parseDockyardEntityId("mem_Xy98Za76Bc54De32")).toEqual({
      kind: "memory",
      id: "mem_Xy98Za76Bc54De32",
    });
    expect(parseDockyardEntityId("rev_7sOS5e29C85MJYxn")).toEqual({
      kind: "review",
      id: "rev_7sOS5e29C85MJYxn",
    });
    expect(parseDockyardEntityId("uq_9kLmNoPqRsTuVwXy")).toEqual({
      kind: "question",
      id: "uq_9kLmNoPqRsTuVwXy",
    });
  });

  it("rejects composite ids, paths, and unrelated code spans", () => {
    expect(parseDockyardEntityId("d7:coordinator:ws_TJ9t4WBwAv8m5De4:87BAKGdAw20")).toBeNull();
    expect(parseDockyardEntityId("ws_TJ9t4WBwAv8m5De4/extra")).toBeNull();
    expect(parseDockyardEntityId("ws_12")).toBeNull();
    expect(parseDockyardEntityId("src/ws_client.ts")).toBeNull();
  });
});

describe("collectInlineDockyardReferences", () => {
  it("matches bare ids surrounded by prose and punctuation while skipping composite ids and paths", () => {
    const text =
      "Subscribed to ws_TJ9t4WBwAv8m5De4, completed wsi_Task1234567890 (see mem_Note1234567890), " +
      "reviewed rev_7sOS5e29C85MJYxn and answered uq_9kLmNoPqRsTuVwXy. " +
      "Ignore d7:coordinator:ws_TJ9t4WBwAv8m5De4:abc, foo_ws_TJ9t4WBwAv8m5De4, /workstreams/ws_TJ9t4WBwAv8m5De4, " +
      "ws_TJ9t4WBwAv8m5De4.ts, and src\\ws_TJ9t4WBwAv8m5De4\\a.";

    expect(hasInlineDockyardReferenceCandidate(text)).toBe(true);
    expect(
      collectInlineDockyardReferences(text).map(({ kind, id, rawText }) => ({ kind, id, rawText })),
    ).toEqual([
      { kind: "workstream", id: "ws_TJ9t4WBwAv8m5De4", rawText: "ws_TJ9t4WBwAv8m5De4" },
      { kind: "workstream-item", id: "wsi_Task1234567890", rawText: "wsi_Task1234567890" },
      { kind: "memory", id: "mem_Note1234567890", rawText: "mem_Note1234567890" },
      { kind: "review", id: "rev_7sOS5e29C85MJYxn", rawText: "rev_7sOS5e29C85MJYxn" },
      { kind: "question", id: "uq_9kLmNoPqRsTuVwXy", rawText: "uq_9kLmNoPqRsTuVwXy" },
    ]);
  });

  it("returns empty when no candidate prefixes exist", () => {
    expect(hasInlineDockyardReferenceCandidate("plain text without ids")).toBe(false);
    expect(collectInlineDockyardReferences("plain text without ids")).toEqual([]);
  });

  it("skips fenced code blocks and converts known ids to plain text titles", () => {
    const text =
      "Route tasks to ws_TJ9t4WBwAv8m5De4\n```\nws_InCodeBlock1234\n```\nand ws_Unknown9999.";
    expect(collectInlineDockyardReferencesOutsideCodeBlocks(text).map((match) => match.id)).toEqual(
      ["ws_TJ9t4WBwAv8m5De4", "ws_Unknown9999"],
    );
    expect(
      dockyardReferencesToPlainText(text, (reference) =>
        reference.id === "ws_TJ9t4WBwAv8m5De4" ? "Hotbed Fixer" : undefined,
      ),
    ).toBe("Route tasks to Hotbed Fixer\n```\nws_InCodeBlock1234\n```\nand ws_Unknown9999.");
  });
});

describe("parseWorkstreamLinkHref", () => {
  it("parses relative, Dockyard-hosted, org-subdomain, and app-origin workstream URLs", () => {
    expect(parseWorkstreamLinkHref("/workstreams/ws_TJ9t4WBwAv8m5De4")).toEqual({
      workstreamId: "ws_TJ9t4WBwAv8m5De4",
    });
    expect(
      parseWorkstreamLinkHref(
        "https://semistrict.d7.semistrict.com/workstreams/ws_TJ9t4WBwAv8m5De4?item=wsi_Task1234567890",
      ),
    ).toEqual({
      workstreamId: "ws_TJ9t4WBwAv8m5De4",
      itemId: "wsi_Task1234567890",
    });
    expect(
      parseWorkstreamLinkHref(
        "https://d7.semistrict.com/workstreams/ws_TJ9t4WBwAv8m5De4#wsi_Task1234567890",
      ),
    ).toEqual({
      workstreamId: "ws_TJ9t4WBwAv8m5De4",
      itemId: "wsi_Task1234567890",
    });
    expect(
      parseWorkstreamLinkHref("http://localhost:5173/workstreams/ws_TJ9t4WBwAv8m5De4/", [
        "http://localhost:5173",
      ]),
    ).toEqual({
      workstreamId: "ws_TJ9t4WBwAv8m5De4",
    });
  });

  it("rejects unrelated origins and invalid workstream paths", () => {
    expect(
      parseWorkstreamLinkHref("https://example.com/workstreams/ws_TJ9t4WBwAv8m5De4"),
    ).toBeNull();
    expect(parseWorkstreamLinkHref("/workstreams/not-a-workstream")).toBeNull();
    expect(parseWorkstreamLinkHref("/workstreams/ws_TJ9t4WBwAv8m5De4/extra")).toBeNull();
  });
});

describe("workstream link formatting", () => {
  it("builds share URLs and escaped Markdown links", () => {
    expect(
      buildWorkstreamShareUrl({
        workstreamId: "ws_TJ9t4WBwAv8m5De4",
        origin: "https://semistrict.d7.semistrict.com/",
      }),
    ).toBe("https://semistrict.d7.semistrict.com/workstreams/ws_TJ9t4WBwAv8m5De4");

    expect(
      formatWorkstreamMarkdownLink({
        workstreamId: "ws_TJ9t4WBwAv8m5De4",
        itemId: "wsi_Task1234567890",
        title: "Falsim [L0] coverage",
        origin: "https://semistrict.d7.semistrict.com",
      }),
    ).toBe(
      "[Falsim \\[L0\\] coverage](https://semistrict.d7.semistrict.com/workstreams/ws_TJ9t4WBwAv8m5De4?item=wsi_Task1234567890)",
    );

    expect(
      formatWorkstreamMarkdownLink({
        workstreamId: "ws_TJ9t4WBwAv8m5De4",
        title: "Fix C:\\src\\[thing]\\a_b",
        origin: "https://semistrict.d7.semistrict.com",
      }),
    ).toBe(
      "[Fix C:&#92;src&#92;&#91;thing&#93;&#92;a&#95;b](https://semistrict.d7.semistrict.com/workstreams/ws_TJ9t4WBwAv8m5De4)",
    );
  });
});
