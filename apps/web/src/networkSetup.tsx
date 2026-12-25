import type { RekernelSetup } from "@t3tools/contracts/rekernel";
import { createRoot } from "react-dom/client";

import { NetworkSetup } from "./components/NetworkSetup";
import { refreshTheme } from "./hooks/useTheme";
import { I18nProvider } from "./i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "./i18n/runtime";

/** Shown instead of the app: its server only runs once Linux does. */
export async function showNetworkSetup(setup: RekernelSetup): Promise<void> {
  refreshTheme();
  startI18n();
  await whenLocaleReady();
  createRoot(document.getElementById("root") as HTMLElement).render(
    <I18nProvider>
      <NetworkSetup onStart={setup.start} />
    </I18nProvider>,
  );
}
