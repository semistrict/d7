import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { DockyardMachines } from "./DockyardMachines";
import "~/index.css";

it("offers linking from the local app and identifies offline machines for removal", async () => {
  vi.stubGlobal("__DOCKYARD_CLOUD__", true);
  vi.stubGlobal("__D7_RELAY__", { accountId: "owner", relayUrl: "https://d7.example" });
  const machines = [{ id: "local", label: "Office Mac", online: false }];
  const request = vi.fn(async () => Response.json(machines));
  vi.stubGlobal("fetch", request);
  try {
    await using screen = await render(<DockyardMachines />);
    await expect.element(screen.getByText("Office Mac")).toBeVisible();
    await expect.element(screen.getByText("Offline")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Unlink" })).toBeVisible();
    await expect.element(screen.getByText(/choose Connect to D7/)).toBeVisible();
    expect(request).toHaveBeenCalledWith(
      "/api/dockyard/machines",
      expect.objectContaining({ method: "POST", headers: { "X-D7-Account": "owner" } }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
