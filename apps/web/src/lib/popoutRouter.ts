import type { NavigateOptions } from "@tanstack/react-router";

import type { AppRouter } from "../router";
import { revealThreadPopout, useThreadPopoutStore } from "../threadPopoutStore";
import { isThreadRoutePathname } from "../threadRoutes";

/**
 * The router as a pop-out's chat uses it. The app has one router, and its location is what the
 * main window shows, so a pop-out never follows it. Going somewhere from a pop-out is a request
 * to show that place: in the window of the thread it names, or else in the main window, which
 * comes to the front.
 */
export function createPopoutRouter(router: AppRouter): AppRouter {
  const navigate = (options: NavigateOptions) => {
    const location = router.buildLocation(options);
    const target = useThreadPopoutStore
      .getState()
      .popouts.find((popout) => isThreadRoutePathname(location.pathname, popout.threadRef));
    if (target === undefined) {
      void window.desktopBridge?.revealWindow();
      return router.navigate(options);
    }
    revealThreadPopout(target.threadRef);
    return Promise.resolve();
  };
  return Object.create(router, { navigate: { value: navigate } });
}
