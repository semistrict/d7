import type { Action } from "./action.ts";
import { memberActions, memoryActions, projectActions } from "./libraryActions.ts";
import { reviewActions } from "./reviewActions.ts";
import { itemActions, taskActions } from "./taskActions.ts";
import { threadActions, workstreamActions } from "./workstreamActions.ts";

/** Everything that can be done in Dockyard 7. Agents' code reaches it through `objects.ts`. */
const api: Readonly<Record<string, Readonly<Record<string, Action>>>> = {
  workstreams: workstreamActions,
  threads: threadActions,
  items: itemActions,
  tasks: taskActions,
  members: memberActions,
  projects: projectActions,
  memories: memoryActions,
  reviews: reviewActions,
};

/** Each action under its path, such as `workstreams.list`. */
export const actions: ReadonlyMap<string, Action> = new Map(
  Object.entries(api).flatMap(([namespace, methods]) =>
    Object.entries(methods).map(([name, action]) => [`${namespace}.${name}`, action] as const),
  ),
);

/** The paths of the actions machines may still call by the tool they used to be. */
export const legacyPaths: ReadonlyMap<string, string> = new Map(
  [...actions].flatMap(([path, { legacy }]) => (legacy ? [[legacy.name, path] as const] : [])),
);
