import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

const directory = NodePath.resolve(
  NodeProcess.env.T3CODE_HOME || NodePath.join(NodeOS.homedir(), ".t3"),
);
const file = NodePath.join(directory, "d7-machine");
if (NodeProcess.argv[2] === "--unlink") {
  await NodeFSP.rm(file, { force: true });
  NodeProcess.stdout.write("Restart the server and unlink in D7 to delete the cloud copy.\n");
} else {
  if (!NodeProcess.stdin.isTTY) throw new Error("Run in an interactive terminal.");
  NodeProcess.stdin.setRawMode(true);
  NodeProcess.stdout.write(
    "Only use a key from your own D7 account. Its owner can control this machine and read all thread history.\nPaste your D7 key and press Enter (hidden): ",
  );
  NodeProcess.stdin.setEncoding("utf8");
  let key = "";
  try {
    for await (const input of NodeProcess.stdin.iterator({ destroyOnReturn: false })) {
      if (input.includes("\u0003")) throw new Error("Cancelled");
      key += input;
      if (/[\r\n]/.test(input) || key.length > 64) break;
    }
  } finally {
    NodeProcess.stdin.setRawMode(false);
    NodeProcess.stdin.destroy();
  }
  key = key.trim();
  if (!/^[\w-]{43}$/.test(key)) throw new Error("Invalid key");
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(file, key, { flag: "wx", mode: 0o600 });
  NodeProcess.stdout.write("\nRestart the D7 server to connect.\n");
}
