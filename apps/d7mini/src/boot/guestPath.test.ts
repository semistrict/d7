import { expect, it } from "vite-plus/test";

import { hostFolderPath, unusedPath } from "./guestPath.ts";

it.each([
  ["/Users/me/src", "app", "/Users/me/src/app"],
  ["/Users/me/src/", "app", "/Users/me/src/app"],
  ["/Users/me/src/app", "app", "/Users/me/src/app"],
  ["/", "app", "/app"],
  ["src", "app", "/src/app"],
])("puts a folder picked for %s at the path the user expects", (parent, name, path) => {
  expect(hostFolderPath(parent, name)).toBe(path);
});

it("never mounts a second folder over the first one with the same name", async () => {
  const used = new Set(["/home/app", "/home/app-2"]);
  expect(await unusedPath("/home/app", async (path) => used.has(path))).toBe("/home/app-3");
});
