/* oxlint-disable effecttsgo/node-builtin-import -- Build script that only runs in Node. */
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const root = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);

export const run = (command: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(command, args, { stdio: "inherit", cwd: root });

/** Images are named after their content, so an upload never changes what an open tab uses. */
export const contentName = (hash: { digest(encoding: "hex"): string }) =>
  hash.digest("hex").slice(0, 16);

/** Puts an image where the Worker's `/images/` route reads it. */
export function upload(file: string, name: string, contentType: string): void {
  const bucket = ["--bucket-name", "d7mini-images"];
  run("cf", [
    "r2",
    "objects",
    "put",
    name,
    ...bucket,
    "--file",
    file,
    "--content-type",
    contentType,
  ]);
}
