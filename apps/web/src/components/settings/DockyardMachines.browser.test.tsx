import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { DockyardMachines } from "./DockyardMachines";
import "~/index.css";

it("shows the linked host and never displays the machine key", async () => {
  vi.stubGlobal("__DOCKYARD_CLOUD__", true);
  vi.stubGlobal("__D7_RELAY__", { accountId: "owner", relayUrl: "https://d7.example" });
  const machines = [{ id: "local", label: "Office Mac", online: false }];
  const request = vi.fn(async (path: string) =>
    Response.json(path.endsWith("create") ? { key: "private-link" } : machines),
  );
  vi.stubGlobal("fetch", request);
  try {
    await using screen = await render(<DockyardMachines />);
    await expect.element(screen.getByText("Office Mac")).toBeVisible();
    await expect.element(screen.getByText("Offline")).toBeVisible();
    await screen.getByRole("button", { name: "Add" }).click();
    await expect.element(screen.getByRole("button", { name: "Copy" })).toBeVisible();
    expect(screen.container.textContent).not.toContain("private-link");
    expect(request).toHaveBeenCalledWith(
      "/api/dockyard/machines?action=create",
      expect.objectContaining({ method: "POST", headers: { "X-D7-Account": "owner" } }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
