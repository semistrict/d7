/* oxlint-disable effecttsgo/node-builtin-import -- Test script that only runs in Node. */
/**
 * Opens the built site in Chromium the way a new visitor does, and checks that Linux and the server
 * start in the page and that a project opens. The server runs there on a partial Node.js, so it can
 * fail to start although it works everywhere else. Deploys run this first.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { DockyardLinkState } from "@t3tools/contracts/environmentHttp";
import { chromium, type Page } from "playwright-core";
import { preview } from "vite";

import { root } from "../scripts/images.ts";

/** Only for a page that hangs: it gives up by itself when the server does not answer in a minute. */
const BOOT_TIMEOUT_MS = 300_000;
const STEP_TIMEOUT_MS = 30_000;
/** The project that Linux starts the server in, as `guest/init.c` names its folder. */
const PROJECT = "workspace";
const SIGNED_IN: DockyardLinkState = { status: "linked" };
const artifacts = NodePath.join(root, "boot-check");

/**
 * Signed out, a dialog covers the app. The page answers its server's routes itself, out of reach of
 * Playwright's request interception, so this wraps the `fetch` that the boot layer installs.
 */
function answerAsSignedIn(link: DockyardLinkState): void {
  let current = window.fetch;
  Object.defineProperty(window, "fetch", {
    configurable: true,
    get: () => current,
    set: (installed: typeof window.fetch) => {
      current = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        return url.pathname === "/api/connect/dockyard"
          ? Response.json(link)
          : installed(input, init);
      };
    },
  });
}

/** Everything Linux and the server printed since they started. */
const linuxConsole = (page: Page) =>
  page.evaluate(async () => {
    const reader = window.__rekernel?.vm.output.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const chunk = await Promise.race([
        reader?.read(),
        new Promise<undefined>((resolve) => setTimeout(resolve, 1_000)),
      ]);
      if (!chunk?.value) return text;
      text += decoder.decode(chunk.value, { stream: true });
    }
  });

async function checkBoot(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await page.getByRole("button", { name: "Start Linux" }).click();

  const booted = await page.waitForFunction(() => window.__T3_BROWSER_BOOTED__, undefined, {
    timeout: BOOT_TIMEOUT_MS,
  });
  const result = await booted.jsonValue();
  if (!result?.ok) throw new Error(result?.error ?? "The page did not say how starting went.");
  console.log(`Linux started in ${result.bootMs} ms, the server in ${result.serverReadyMs} ms.`);

  await page.getByRole("button", { name: "Start without an agent" }).click();
  await page.getByRole("button", { name: `New thread in ${PROJECT}` }).waitFor();
  await page.getByRole("textbox", { name: "Message New thread" }).fill("Boot check draft");
  await page.getByText("Boot check draft", { exact: true }).first().waitFor();
}

const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "d7mini-boot-check-"));
const site = await preview({ root, logLevel: "warn", preview: { host: "localhost", port: 0 } });
// A private window cannot keep Linux's disk, so this needs a real profile.
const browser = await chromium.launchPersistentContext(profile, {
  viewport: { width: 1280, height: 800 },
});
const page = browser.pages()[0] ?? (await browser.newPage());
NodeFS.mkdirSync(artifacts, { recursive: true });
try {
  page.on("console", (message) => {
    if (message.type() !== "debug") console.log(`[page] ${message.text()}`);
  });
  page.on("pageerror", (error) => console.log(`[page] ${error.stack ?? error.message}`));
  page.setDefaultTimeout(STEP_TIMEOUT_MS);
  await browser.addInitScript(answerAsSignedIn, SIGNED_IN);
  const url = site.resolvedUrls?.local[0];
  if (!url) throw new Error("The preview has no address.");
  await checkBoot(page, url);
  console.log("d7mini starts, and its project opens.");
} catch (error) {
  console.error("d7mini does not start:", error);
  console.error(await linuxConsole(page).catch(() => "Linux's console could not be read."));
  process.exitCode = 1;
} finally {
  await page.screenshot({ path: NodePath.join(artifacts, "page.png") }).catch(console.error);
  await browser.close();
  await site.close();
  NodeFS.rmSync(profile, { recursive: true, force: true });
}
