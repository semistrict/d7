import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { renderRichText } from "../RichText";
import { RichTextContext } from "../richContent";
import { AnchoredToastProvider, ToastProvider, toastManager } from "./toast";

describe("toastManager", () => {
  it("shows a toast added before any provider mounted", async () => {
    toastManager.add({ type: "info", title: "Raised before the first render" });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    await expect.element(page.getByText("Raised before the first render")).toBeVisible();
  });

  it("clamps a long error description unless the toast asks for all of it", async () => {
    const clamped = "Clamped: the peer said no. ".repeat(8);
    const whole = "Whole: the peer said no. ".repeat(8);
    toastManager.add({ type: "error", title: "Clamped error", description: clamped });
    toastManager.add({
      type: "error",
      title: "Whole error",
      description: whole,
      data: { fullDescription: true },
    });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    const description = (text: string) =>
      page.getByText(text.trim()).element().closest("[data-slot=toast-description]");
    await expect.element(page.getByText(whole.trim())).toBeVisible();
    expect(description(clamped)).toHaveClass("line-clamp-4");
    expect(description(whole)).not.toHaveClass("line-clamp-4");
  });

  it("renders text as the rest of the app does, so what it names opens", async () => {
    toastManager.add({
      type: "success",
      title: "Filed [Fix login](/workstreams/ws_Alpha1234?item=wsi_Login1234)",
      description: "Run `pnpm test` first.",
      data: { about: "[Alpha](/workstreams/ws_Alpha1234)" },
    });

    await using _screen = await render(
      <RichTextContext value={renderRichText}>
        <ToastProvider>{null}</ToastProvider>
      </RichTextContext>,
    );

    await expect
      .element(page.getByRole("link", { name: "Fix login" }))
      .toHaveAttribute("href", "/workstreams/ws_Alpha1234?item=wsi_Login1234");
    await expect
      .element(page.getByRole("link", { name: "Alpha" }))
      .toHaveAttribute("href", "/workstreams/ws_Alpha1234");
    await expect.element(page.getByText("pnpm test", { exact: true })).toBeVisible();
    expect(page.getByText("pnpm test", { exact: true }).element().tagName).toBe("CODE");
  });

  it("keeps the empty anchored toast viewport out of the accessibility tree", async () => {
    await using _screen = await render(<AnchoredToastProvider>{null}</AnchoredToastProvider>);

    const anchoredViewport = document.querySelector("[data-slot=toast-viewport-anchored]");
    expect(anchoredViewport).toHaveAttribute("aria-live", "polite");
    expect(anchoredViewport).not.toHaveAttribute("tabindex");
    expect(anchoredViewport).toHaveProperty("onclick", null);
    expect(document.querySelector("[data-slot=toast-portal-anchored]")).toHaveAttribute(
      "role",
      "none",
    );
  });
});
