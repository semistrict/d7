import type { ActionCaller } from "../transact/action.ts";

/** Alice, an administrator, in an open thread on a linked machine. */
export const actionCaller = (overrides: Partial<ActionCaller> = {}): ActionCaller => ({
  userId: "u_alice",
  login: "alice",
  displayName: "Alice",
  avatarUrl: null,
  isAdmin: true,
  canWrite: true,
  machineId: "m1",
  environmentId: "env-1",
  threadId: "t1",
  ...overrides,
});
