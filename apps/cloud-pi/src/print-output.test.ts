import { expect, it } from "vite-plus/test";

import { printOutput } from "./print-output.ts";

it("prints split UTF-8 and batched RPC messages in order and flushes a final error", async () => {
  const events: string[] = [];
  const output = printOutput(
    {
      async write(chunk, stderr) {
        events.push((stderr ? "stderr " : "stdout ") + new TextDecoder().decode(chunk));
      },
    },
    () => events.push("finish"),
  );
  const bytes = new TextEncoder().encode(
    '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"π"}]}}\n' +
      '{"type":"agent_end"}\n{"type":"response","success":false,"error":"failed"}',
  );
  const split = bytes.indexOf(0xcf) + 1;
  await output.write(bytes.slice(0, split));
  await output.write(bytes.slice(split));
  expect(events).toEqual(["stdout π\n"]);
  await output.write();
  expect(events).toEqual(["stdout π\n", "stderr failed\n", "finish"]);
  expect(output.status).toBe(1);
});
