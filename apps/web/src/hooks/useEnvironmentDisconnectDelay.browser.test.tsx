import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";
import { OwnerWindowContext } from "../lib/ownerWindow";
import {
  useEnvironmentDisconnectDelay,
  useEnvironmentStateHeldFor,
} from "./useEnvironmentDisconnectDelay";

function fakeWindow(visibilityState: DocumentVisibilityState) {
  const document = Object.assign(new EventTarget(), { visibilityState });
  const setVisibility = (next: DocumentVisibilityState) => {
    document.visibilityState = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const view = Object.assign(new EventTarget(), { document }) as unknown as Window;
  return { view, setVisibility };
}

function Probe(props: { readonly environmentId: EnvironmentId | null }) {
  const warningElapsed = useEnvironmentStateHeldFor(props.environmentId, 4_000);
  const disconnectElapsed = useEnvironmentDisconnectDelay(props.environmentId);
  return (
    <div
      data-testid="probe"
      data-warning={String(warningElapsed)}
      data-disconnect={String(disconnectElapsed)}
    />
  );
}

describe("useEnvironmentStateHeldFor", () => {
  it("restarts grace and disconnect delays after suspension even when the hidden render is skipped", async () => {
    using _timers = fakeTimers({ now: 1_000_000 });
    const { view, setVisibility } = fakeWindow("visible");
    const envId = "env-macbook" as EnvironmentId;
    await using screen = await render(
      <OwnerWindowContext value={view}>
        <Probe environmentId={envId} />
      </OwnerWindowContext>,
      { router: false },
    );

    const probe = screen.getByTestId("probe");
    expect(probe).toHaveAttribute("data-warning", "false");
    expect(probe).toHaveAttribute("data-disconnect", "false");

    // Simulate OS suspension where visibility flips hidden -> visible after 30s without painting hidden.
    await act(() => {
      setVisibility("hidden");
      vi.advanceTimersByTime(30_000);
      setVisibility("visible");
    });

    expect(probe).toHaveAttribute("data-warning", "false");
    expect(probe).toHaveAttribute("data-disconnect", "false");

    await act(() => vi.advanceTimersByTime(3_999));
    expect(probe).toHaveAttribute("data-warning", "false");

    await act(() => vi.advanceTimersByTime(1));
    expect(probe).toHaveAttribute("data-warning", "true");
    expect(probe).toHaveAttribute("data-disconnect", "false");

    await act(() => vi.advanceTimersByTime(16_000));
    expect(probe).toHaveAttribute("data-disconnect", "true");
  });
});
