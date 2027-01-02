import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  proseTextQuoteContext,
  pullRequestTextQuoteContext,
} from "@t3tools/client-runtime/pull-request-agent-tasks";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { reviewCommentFromRecord } from "~/lib/composerContextRecords";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { render } from "../../../test/render";
import { Dialog, DialogPanel, DialogPopup } from "../ui/dialog";
import { RichText } from "../RichText";
import {
  CiteableProseRegion,
  ProseQuoteSource,
  ProseSelectionActionsContext,
} from "./ProseSelectionScope";
import {
  ProseSelectionToolbar,
  type RightPanelSelectionQuoteActions,
} from "./ProseSelectionToolbar";

function ProseSelectionHarness(props: { readonly actions: RightPanelSelectionQuoteActions }) {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const counterRef = useRef(0);
  return (
    <div ref={setViewport} data-testid="pr-viewport" style={{ height: 320, overflowY: "auto" }}>
      <div data-quote-source="description">
        <p>Remove the source copy with DropCell for persistent cells.</p>
      </div>
      <div className="invisible">
        <div data-quote-source="hidden">
          <p>HiddenTabText</p>
        </div>
      </div>
      <ProseSelectionToolbar
        viewport={viewport}
        environmentId={EnvironmentId.make("env-1")}
        actions={props.actions}
        buildQuote={({ text, sourceLabel }) =>
          reviewCommentFromRecord(
            pullRequestTextQuoteContext({
              id: `pull-request-quote:458:${++counterRef.current}`,
              number: 458,
              url: "https://github.com/org/repo/pull/458",
              sourceLabel,
              quote: text,
            }),
          )
        }
      />
    </div>
  );
}

describe("ProseSelectionToolbar", () => {
  it("offers Cite (with comment popover) and Ask in side chat for selected prose", async () => {
    const cited: ReviewCommentContext[] = [];
    const updated: ReviewCommentContext[] = [];
    const removed: string[] = [];
    const askedInSideChat: ReviewCommentContext[] = [];
    const actions: RightPanelSelectionQuoteActions = {
      cite: vi.fn((quote) => {
        cited.push(quote);
        return true;
      }),
      updateComment: vi.fn((quote) => {
        updated.push(quote);
      }),
      remove: vi.fn((id) => {
        removed.push(id);
      }),
      askInSideChat: vi.fn((quote) => {
        askedInSideChat.push(quote);
        return true;
      }),
      focusComposer: vi.fn(),
    };
    await using screen = await render(<ProseSelectionHarness actions={actions} />);

    const paragraph = screen.getByText(
      "Remove the source copy with DropCell for persistent cells.",
    );
    await paragraph.dblClick();

    const menu = page.getByRole("toolbar", { name: "Selection actions" });
    await expect.element(menu).toBeVisible();
    await expect.element(menu.getByRole("button", { name: "Ask in side chat" })).toBeVisible();
    await expect
      .element(menu.getByRole("button", { name: "Cite selection in composer" }))
      .toBeVisible();

    await menu.getByRole("button", { name: "Ask in side chat" }).click();
    expect(askedInSideChat).toHaveLength(1);
    expect(askedInSideChat[0]?.filePath).toBe("PR #458 · Description");
    expect(askedInSideChat[0]?.rangeLabel).toBe("quote");
    expect(askedInSideChat[0]?.diff.trim().length).toBeGreaterThan(0);
    await expect.element(menu).not.toBeInTheDocument();

    await paragraph.dblClick();
    await expect.element(menu).toBeVisible();
    await menu.getByRole("button", { name: "Cite selection in composer" }).click();
    expect(cited).toHaveLength(1);

    const commentBox = page.getByRole("textbox", { name: "Comment on selected text" });
    await expect.element(commentBox).toBeVisible();
    await userEvent.type(commentBox, "Why DropCell here?");
    await userEvent.keyboard("{Enter}");
    expect(updated).toHaveLength(1);
    expect(updated[0]?.text).toBe("Why DropCell here?");
    expect(removed).toHaveLength(0);
    await expect.element(commentBox).not.toBeInTheDocument();

    await paragraph.dblClick();
    await expect.element(menu).toBeVisible();
    await menu.getByRole("button", { name: "Cite selection in composer" }).click();
    expect(cited).toHaveLength(2);
    const secondCommentBox = page.getByRole("textbox", { name: "Comment on selected text" });
    await expect.element(secondCommentBox).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(removed).toEqual([cited[1]!.id]);
  });

  it("enables Cite and Ask in side chat automatically for RichText and ProseQuoteSource inside CiteableProseRegion", async () => {
    const committed: ReviewCommentContext[] = [];
    const asked: ReviewCommentContext[] = [];
    const actions: RightPanelSelectionQuoteActions = {
      cite: vi.fn(() => true),
      updateComment: vi.fn(),
      onCommitCite: vi.fn((quote) => {
        committed.push(quote);
      }),
      remove: vi.fn(),
      askInSideChat: vi.fn((quote) => {
        asked.push(quote);
        return true;
      }),
    };

    await using screen = await render(
      <ProseSelectionActionsContext value={actions}>
        <CiteableProseRegion
          environmentId={EnvironmentId.make("env-1")}
          className="h-80 overflow-y-auto"
          buildQuote={({ text, sourceLabel }) =>
            reviewCommentFromRecord(
              proseTextQuoteContext({
                id: `quote:${text.length}`,
                sectionId: "review:1",
                title: "Review #1",
                sourceLabel: sourceLabel || "Review",
                quote: text,
              }),
            )
          }
        >
          <RichText text="Agent summary explains the invariant clearly." />
          <ProseQuoteSource label="guide">
            <h2>Guide stop heading</h2>
          </ProseQuoteSource>
        </CiteableProseRegion>
      </ProseSelectionActionsContext>,
    );

    const richParagraph = screen.getByText("Agent summary explains the invariant clearly.");
    await richParagraph.dblClick();
    const menu = page.getByRole("toolbar", { name: "Selection actions" });
    await expect.element(menu).toBeVisible();
    await menu.getByRole("button", { name: "Ask in side chat" }).click();
    expect(asked).toHaveLength(1);
    expect(asked[0]?.filePath).toBe("Review #1 · Review");

    const heading = screen.getByText("Guide stop heading");
    await heading.dblClick();
    await expect.element(menu).toBeVisible();
    await menu.getByRole("button", { name: "Cite selection in composer" }).click();
    const commentBox = page.getByRole("textbox", { name: "Comment on selected text" });
    await expect.element(commentBox).toBeVisible();
    await userEvent.type(commentBox, "Explain this stop");
    await userEvent.keyboard("{Enter}");
    expect(committed).toHaveLength(1);
    expect(committed[0]?.filePath).toBe("Review #1 · Review guide");
    expect(committed[0]?.text).toBe("Explain this stop");
  });

  it("hides the toolbar when a DialogPanel ScrollArea scrolls the selected passage out of view", async () => {
    const actions: RightPanelSelectionQuoteActions = {
      cite: vi.fn(() => true),
      updateComment: vi.fn(),
      remove: vi.fn(),
      askInSideChat: vi.fn(() => true),
    };

    function DialogScrollHarness() {
      const [panelViewport, setPanelViewport] = useState<HTMLDivElement | null>(null);
      return (
        <ProseSelectionActionsContext value={actions}>
          <Dialog open>
            <DialogPopup className="h-48">
              <DialogPanel viewportRef={setPanelViewport}>
                <CiteableProseRegion
                  viewport={panelViewport}
                  environmentId={EnvironmentId.make("env-1")}
                  buildQuote={({ text, sourceLabel }) =>
                    reviewCommentFromRecord(
                      proseTextQuoteContext({
                        id: "quote:scroll",
                        sectionId: "review:scroll",
                        title: "Review #2",
                        sourceLabel: sourceLabel || "Review",
                        quote: text,
                      }),
                    )
                  }
                >
                  <div className="flex flex-col gap-3">
                    <RichText text="**ScrollableDialogPassage** at the top of the review." />
                    <div style={{ height: 600 }} />
                    <RichText text="Bottom spacer content." />
                  </div>
                </CiteableProseRegion>
              </DialogPanel>
            </DialogPopup>
          </Dialog>
        </ProseSelectionActionsContext>
      );
    }

    await using _screen = await render(<DialogScrollHarness />);
    const topWord = page.getByText("ScrollableDialogPassage", { exact: true });
    await expect.element(topWord).toBeVisible();
    await expect
      .poll(
        () =>
          document.querySelector('[data-slot="dialog-popup"]')?.contains(document.activeElement) ??
          false,
      )
      .toBe(true);
    await topWord.dblClick();
    expect(window.getSelection()?.toString().trim()).toBe("ScrollableDialogPassage");

    const menu = page.getByRole("toolbar", { name: "Selection actions" });
    await expect.element(menu).toBeVisible();

    const viewport = document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    expect(viewport).not.toBeNull();
    viewport!.scrollTop = 500;
    viewport!.dispatchEvent(new Event("scroll"));

    await expect.element(menu).not.toBeInTheDocument();
  });
});
