// Test harness fixture: emits stdout chunks, calls D7_MCP_URL, and pauses on D7_TEST_TRIGGER_FILE.
import * as NodeFS from "node:fs";

const mcpUrl = process.env.D7_MCP_URL;
const mcpToken = process.env.D7_MCP_TOKEN;
const triggerFile = process.env.D7_TEST_TRIGGER_FILE;

process.stdout.write("chunk-1: booted\n");

if (mcpUrl && mcpToken) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${mcpToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "d7_set_title",
      params: { title: "Renamed from Cloud MCP" },
    }),
  });
  const payload = await res.json();
  process.stdout.write(`mcp-reply: ${JSON.stringify(payload.result)}\n`);
}

if (triggerFile) {
  while (!NodeFS.existsSync(triggerFile)) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

process.stdout.write("chunk-2: emitted-during-cloud-deploy\n");
await new Promise((resolve) => setTimeout(resolve, 25));
process.stdout.write("chunk-3: finished-cleanly\n");
