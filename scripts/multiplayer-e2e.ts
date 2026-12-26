// oxlint-disable effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-random, effecttsgo/node-builtin-import -- standalone Playwright multiplayer E2E test runner with no Effect runtime
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import type { Page } from "playwright-core";
import {
  assert,
  GITEA_USERS,
  MultiplayerHarness,
  waitUntil,
  type DockyardUserSession,
  type LocalLaptopInstance,
} from "./multiplayer-e2e/harness.ts";
import { startFlamingoStandIn } from "./multiplayer-e2e/flamingoStandIn.ts";

interface ContextResponse {
  readonly user: {
    readonly userId: string;
    readonly login: string;
    readonly displayName: string;
    readonly myTeamSlugs?: ReadonlyArray<string>;
  };
  readonly activeOrg: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly role: string;
  };
  readonly orgs: ReadonlyArray<{
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly isPersonal?: boolean;
  }>;
  readonly teams: ReadonlyArray<{
    readonly teamId: string;
    readonly slug: string;
    readonly name: string;
    readonly isMember?: boolean;
  }>;
  readonly members: ReadonlyArray<{
    readonly userId: string;
    readonly login: string;
    readonly displayName: string;
    readonly role: string;
    readonly teamSlugs?: ReadonlyArray<string>;
  }>;
  readonly forge: {
    readonly kind: string;
    readonly displayName: string;
  };
}

interface WorkstreamSummaryResponse {
  readonly workstream: {
    readonly id: string;
    readonly title: string;
    readonly goal: string;
    readonly status: string;
    readonly teamSlug: string | null;
    readonly teamId: string | null;
  };
}

interface WorkstreamDetailResponse {
  readonly workstream: {
    readonly id: string;
    readonly title: string;
    readonly goal: string;
    readonly status: string;
    readonly teamSlug: string | null;
  };
  readonly items: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly title: string;
    readonly body: string;
    readonly status: string | null;
    readonly author: {
      readonly userId: string;
      readonly displayName: string;
    };
  }>;
}

interface WorkstreamItemResponse {
  readonly item: {
    readonly id: string;
    readonly kind: string;
    readonly title: string;
    readonly status: string | null;
  };
}

interface ThreadAccessSummaryResponse {
  readonly access?: {
    readonly threadId: string;
    readonly accessMode: "private" | "org_view" | "org_collaborate";
    readonly myRole: "owner" | "collaborate" | "view" | "none";
    readonly collaboratorUserIds?: ReadonlyArray<string>;
    readonly collaboratorTeamIds?: ReadonlyArray<string>;
  };
}

const rawArgs = process.argv.slice(2);
const cliArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
const { values } = NodeUtil.parseArgs({
  args: cliArgs,
  options: {
    headed: { type: "boolean", default: false },
    "skip-web-build": { type: "boolean", default: false },
    "keep-running": { type: "boolean", default: false },
    filter: { type: "string" },
    "cloud-port": { type: "string", default: "8787" },
    "gitea-port": { type: "string", default: "3000" },
  },
});

const filterPattern = values.filter?.trim().toLowerCase() ?? "";

async function runSuite(name: string, fn: () => Promise<void>): Promise<"passed" | "skipped"> {
  if (filterPattern && !name.toLowerCase().includes(filterPattern)) {
    console.log(`○ SKIP  ${name}`);
    return "skipped";
  }
  const startedAt = Date.now();
  console.log(`\n▶ RUN   ${name}`);
  await fn();
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`✓ PASS  ${name} (${elapsed}s)`);
  return "passed";
}

/** Signs a fresh laptop in through its startup gate, in a browser already signed in as its user. */
async function linkLaptop(
  harness: MultiplayerHarness,
  session: DockyardUserSession,
  laptop: LocalLaptopInstance,
) {
  // Clean up any stale offline test machines on the account before linking so repeated runs never hit the 32-machine cap.
  const context = await session.apiJson<{ user?: { userId?: string } }>("/api/dockyard/context");
  const accountId = context.ok ? context.data.user?.userId : null;
  if (accountId) {
    const listRes = await session.page.request.post(
      `${harness.cloudOrigin}/api/dockyard/machines`,
      { headers: { "X-D7-Account": accountId } },
    );
    if (listRes.ok()) {
      const rows = (await listRes.json()) as Array<{ id: string; online: boolean }>;
      for (const row of rows) {
        if (!row.online) {
          await session.page.request.post(
            `${harness.cloudOrigin}/api/dockyard/machines?action=unlink&id=${encodeURIComponent(row.id)}`,
            { headers: { "X-D7-Account": accountId } },
          );
        }
      }
    }
  }

  await laptop.context.addCookies(await session.context.cookies(harness.cloudOrigin));

  const gate = laptop.page.locator('[data-dockyard-startup-gate="true"]');
  await gate.waitFor({ state: "visible", timeout: 25_000 });
  await gate.locator('button:has-text("Sign in with GitHub")').click();
  // The gate sends this tab to the website, which confirms the account and returns it signed in.
  await laptop.page.locator('button:has-text("Continue as @")').click({ timeout: 15_000 });
  await laptop.page.waitForURL((url) => url.origin === laptop.url, { timeout: 20_000 });
  await laptop.page
    .locator('[aria-label="Threads"], button:has-text("Start")')
    .first()
    .waitFor({ timeout: 25_000 });
  await gate.waitFor({ state: "hidden", timeout: 20_000 });

  // Dismiss /welcome if shown so we enter the main sidebar workspace
  const startBtn = laptop.page.locator('button:has-text("Start")').first();
  if (await startBtn.isVisible().catch(() => false)) {
    await startBtn.click();
  }
}

function openLaptopDatabase(laptop: LocalLaptopInstance) {
  return new NodeSqlite.DatabaseSync(NodePath.join(laptop.homeDir, "userdata", "statev2.sqlite"), {
    readOnly: true,
  });
}

/** The latest state of a thread in a laptop's own database. */
function readLaptopThread(laptop: LocalLaptopInstance, threadId: string) {
  const db = openLaptopDatabase(laptop);
  try {
    const row = db
      .prepare("SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?")
      .get(threadId) as { payload_json: string } | undefined;
    return row
      ? (JSON.parse(row.payload_json) as {
          worktreePath: string | null;
          historyOrigin?: string;
          modelSelection: { instanceId: string };
          sidePanels?: ReadonlyArray<{ url?: string }>;
        })
      : null;
  } finally {
    db.close();
  }
}

/** The agent's finished answers to `prompt`. A forked thread can hold the same words already. */
function readAnswers(laptop: LocalLaptopInstance, prompt: string) {
  const db = openLaptopDatabase(laptop);
  try {
    return db
      .prepare(
        `SELECT answer.payload_json ->> '$.text' AS text
         FROM orchestration_v2_projection_messages AS answer
         JOIN orchestration_v2_projection_messages AS prompt USING (thread_id)
         WHERE answer.role = 'assistant' AND answer.streaming = 0
           AND answer.created_at > prompt.created_at
           AND prompt.role = 'user' AND prompt.payload_json ->> '$.text' = ?`,
      )
      .all(prompt)
      .map((row) => String(row.text));
  } finally {
    db.close();
  }
}

/** Sends a message from the open thread and waits for the replay agent's scripted answer. */
async function sendPrompt(laptop: LocalLaptopInstance, text: string, answer: string) {
  const composer = laptop.page.locator('[contenteditable="true"]').first();
  await composer.waitFor({ state: "visible", timeout: 15_000 });
  await composer.click();
  await laptop.page.keyboard.type(text);
  await laptop.page.keyboard.press("Enter");
  await waitUntil(
    `${laptop.label}'s agent answers`,
    async () => {
      const answers = readAnswers(laptop, text);
      if (answers.some((entry) => entry.includes(answer))) return true;
      throw new Error(`the answers are ${JSON.stringify(answers)}`);
    },
    30_000,
  );
}

async function waitForThreadPage(session: { readonly page: Page }, sourceThreadId: string) {
  return waitUntil(
    "the fork opened",
    async () => {
      const [, envId, threadId, ...rest] = new URL(session.page.url()).pathname.split("/");
      const id = decodeURIComponent(threadId ?? "");
      if (!envId || !id || rest.length > 0 || id === sourceThreadId) {
        const body = await session.page.locator("body").innerText();
        throw new Error(`${session.page.url()} shows ${JSON.stringify(body.slice(-1_500))}`);
      }
      return { envId: decodeURIComponent(envId), threadId: id };
    },
    25_000,
  );
}

async function openWorkstream(session: DockyardUserSession, cloudOrigin: string, wsId: string) {
  await session.page.goto(`${cloudOrigin}/workstreams/${encodeURIComponent(wsId)}`, {
    waitUntil: "domcontentloaded",
  });
  await session.page
    .locator('[data-dockyard-org-switcher="true"]')
    .waitFor({ state: "visible", timeout: 20_000 });
}

async function countFollowButtons(session: DockyardUserSession, displayName: string) {
  return session.page.evaluate((name) => {
    const selector = `button[aria-label="Follow ${name}"], button[aria-label="Stop following ${name}"]`;
    return Array.from(document.querySelectorAll(selector)).filter(
      (el) => !el.closest('[aria-label="Threads"]'),
    ).length;
  }, displayName);
}

async function main() {
  const harness = new MultiplayerHarness({
    headed: values.headed,
    skipWebBuild: values["skip-web-build"],
    keepRunning: values["keep-running"],
    cloudPort: Number(values["cloud-port"]),
    giteaPort: Number(values["gitea-port"]),
  });

  const runSuffix = Date.now().toString(36).slice(-5);
  const suiteResults: Array<{ name: string; status: "passed" | "skipped" }> = [];

  try {
    await harness.start();

    // Open 4 simultaneous isolated browser sessions:
    // - alice-1 & alice-2: SAME user across 2 separate browser sessions / laptops
    // - bob: second distinct user (acme member, team: core-eng)
    // - carol: third distinct user (acme member, team: design)
    const [alice1, alice2, bob, carol] = await Promise.all([
      harness.createUserSession("alice-1", GITEA_USERS.alice),
      harness.createUserSession("alice-2", GITEA_USERS.alice),
      harness.createUserSession("bob", GITEA_USERS.bob),
      harness.createUserSession("carol", GITEA_USERS.carol),
    ]);

    const aliceCtxRef: { value: ContextResponse | null } = { value: null };
    const bobCtxRef: { value: ContextResponse | null } = { value: null };
    const carolCtxRef: { value: ContextResponse | null } = { value: null };

    suiteResults.push({
      name: "1. Multi-user & same-user Gitea OAuth2 login, org & team sync",
      status: await runSuite(
        "1. Multi-user & same-user Gitea OAuth2 login, org & team sync",
        async () => {
          // Switch all 4 sessions into the shared "acme" org
          await Promise.all([
            alice1.switchToOrg("acme"),
            alice2.switchToOrg("acme"),
            bob.switchToOrg("acme"),
            carol.switchToOrg("acme"),
          ]);

          const [a1Ctx, a2Ctx, bCtx, cCtx] = await Promise.all([
            alice1.apiJson<ContextResponse>("/api/dockyard/context"),
            alice2.apiJson<ContextResponse>("/api/dockyard/context"),
            bob.apiJson<ContextResponse>("/api/dockyard/context"),
            carol.apiJson<ContextResponse>("/api/dockyard/context"),
          ]);

          for (const [label, res] of [
            ["alice-1", a1Ctx],
            ["alice-2", a2Ctx],
            ["bob", bCtx],
            ["carol", cCtx],
          ] as const) {
            assert(res.ok, `${label} /api/dockyard/context failed (${res.status})`);
            assert(res.data.forge.kind === "gitea", `${label} expected forge.kind=gitea`);
            assert(res.data.activeOrg.slug === "acme", `${label} expected activeOrg=acme`);
          }

          assert(
            a1Ctx.data.user.userId &&
              a1Ctx.data.user.userId === a2Ctx.data.user.userId &&
              a1Ctx.data.user.login === "alice",
            "alice-1 and alice-2 must resolve to the same authenticated alice user",
          );
          assert(bCtx.data.user.login === "bob", "bob session must authenticate as bob");
          assert(cCtx.data.user.login === "carol", "carol session must authenticate as carol");
          assert(
            a1Ctx.data.activeOrg.role === "admin" || a1Ctx.data.activeOrg.role === "owner",
            `alice should be org admin/owner, got ${a1Ctx.data.activeOrg.role}`,
          );
          assert(
            bCtx.data.teams.some((t) => t.slug === "core-eng" && t.isMember),
            "bob must belong to core-eng team",
          );
          assert(
            cCtx.data.teams.some((t) => t.slug === "design" && t.isMember),
            "carol must belong to design team",
          );
          assert(
            !cCtx.data.teams.some((t) => t.slug === "core-eng" && t.isMember),
            "carol must NOT belong to core-eng team",
          );

          // Verify bottom-left account switcher reflects each user's identity in the UI
          for (const [session, expectedName] of [
            [alice1, "Alice Chen"],
            [alice2, "Alice Chen"],
            [bob, "Bob Rivera"],
            [carol, "Carol Patel"],
          ] as const) {
            const text = await session.page
              .locator('[data-dockyard-org-switcher="true"]')
              .innerText();
            assert(
              text.includes(expectedName) && text.toLowerCase().includes("acme"),
              `${session.label} bottom-left switcher missing "${expectedName}" / "acme": got ${JSON.stringify(text)}`,
            );
          }

          aliceCtxRef.value = a1Ctx.data;
          bobCtxRef.value = bCtx.data;
          carolCtxRef.value = cCtx.data;
        },
      ),
    });

    // Shared workstreams created during tests so later suites reuse them cleanly
    let wsOrgId = "";
    let wsTeamId = "";
    const wsOrgTitle = `Ship Multiplayer ${runSuffix}`;
    const wsTeamTitle = `Core Engine ${runSuffix}`;

    suiteResults.push({
      name: "2. Live Workstreams sync across 4 sessions (org + team scoping, tasks, checks, notes)",
      status: await runSuite(
        "2. Live Workstreams sync across 4 sessions (org + team scoping, tasks, checks, notes)",
        async () => {
          const createOrgWs = await alice1.apiJson<WorkstreamSummaryResponse>(
            "/api/dockyard/workstreams",
            {
              method: "POST",
              body: {
                title: wsOrgTitle,
                goal: "Coordinate multi-laptop E2E verification",
                template: "feature",
              },
            },
          );
          assert(
            createOrgWs.ok && createOrgWs.data.workstream?.id,
            `Failed to create org workstream (${createOrgWs.status})`,
          );
          wsOrgId = createOrgWs.data.workstream.id;

          const createTeamWs = await alice1.apiJson<WorkstreamSummaryResponse>(
            "/api/dockyard/workstreams",
            {
              method: "POST",
              body: {
                title: wsTeamTitle,
                goal: "Core engineering track",
                template: "feature",
                teamSlug: "core-eng",
              },
            },
          );
          assert(
            createTeamWs.ok && createTeamWs.data.workstream?.id,
            `Failed to create team workstream (${createTeamWs.status})`,
          );
          wsTeamId = createTeamWs.data.workstream.id;
          assert(
            createTeamWs.data.workstream.teamSlug === "core-eng",
            `Expected teamSlug="core-eng", got ${String(createTeamWs.data.workstream.teamSlug)}`,
          );

          // Verify LIVE push (no page reload!) into alice-2, bob, and carol's sidebars
          for (const peer of [alice2, bob, carol]) {
            await waitUntil(
              `${peer.label} sees "${wsOrgTitle}" live in sidebar without reload`,
              async () =>
                (
                  await peer.page
                    .locator('[aria-label="Threads"]')
                    .first()
                    .innerText({ timeout: 2_000 })
                ).includes(wsOrgTitle),
              15_000,
            );
          }

          // Open the org workstream in all 4 sessions simultaneously
          await Promise.all([
            openWorkstream(alice1, harness.cloudOrigin, wsOrgId),
            openWorkstream(alice2, harness.cloudOrigin, wsOrgId),
            openWorkstream(bob, harness.cloudOrigin, wsOrgId),
            openWorkstream(carol, harness.cloudOrigin, wsOrgId),
          ]);

          // Alice adds a task and a check; Bob adds a note & updates the task status
          const taskTitle = `Verify live sync ${runSuffix}`;
          const createdTask = await alice1.apiJson<WorkstreamItemResponse>(
            `/api/dockyard/workstreams/${encodeURIComponent(wsOrgId)}/items`,
            {
              method: "POST",
              body: { kind: "task", title: taskTitle, body: "Initial task from Alice" },
            },
          );
          assert(createdTask.ok, `Alice add task failed (${createdTask.status})`);

          const checkTitle = `All 4 sessions green ${runSuffix}`;
          const createdCheck = await alice1.apiJson<WorkstreamItemResponse>(
            `/api/dockyard/workstreams/${encodeURIComponent(wsOrgId)}/items`,
            {
              method: "POST",
              body: { kind: "check", title: checkTitle, status: "passing" },
            },
          );
          assert(createdCheck.ok, `Alice add check failed (${createdCheck.status})`);

          // Assert Bob, Carol, and Alice-2 all see Alice's task live in the DOM
          for (const peer of [alice2, bob, carol]) {
            await waitUntil(
              `${peer.label} sees task "${taskTitle}" live`,
              async () => (await peer.page.locator("body").innerText()).includes(taskTitle),
              15_000,
            );
          }

          // Switch alice-1, alice-2, and carol to the "Notes & Decisions" tab BEFORE Bob posts,
          // so we verify Bob's note streams live into all 3 panes without a page reload.
          for (const peer of [alice1, alice2, carol]) {
            await peer.page.locator('[role="tab"]:has-text("Notes")').first().click();
          }

          // Bob marks Alice's task done and posts a handoff note
          const bobNote = `Bob verified from laptop 3 (${runSuffix})`;
          const bobPatch = await bob.apiJson(
            `/api/dockyard/workstreams/${encodeURIComponent(wsOrgId)}/items/${encodeURIComponent(createdTask.data.item.id)}`,
            { method: "PATCH", body: { status: "done" } },
          );
          assert(bobPatch.ok, `Bob task patch failed (${bobPatch.status})`);

          const bobPostNote = await bob.apiJson(
            `/api/dockyard/workstreams/${encodeURIComponent(wsOrgId)}/items`,
            { method: "POST", body: { kind: "note", title: "Handoff", body: bobNote } },
          );
          assert(bobPostNote.ok, `Bob add note failed (${bobPostNote.status})`);

          // Verify Alice-1, Alice-2, and Carol receive Bob's note live with attribution
          for (const peer of [alice1, alice2, carol]) {
            await waitUntil(
              `${peer.label} sees Bob's note "${bobNote}" live`,
              async () => (await peer.page.locator("body").innerText()).includes(bobNote),
              15_000,
            );
          }

          const detail = await carol.apiJson<WorkstreamDetailResponse>(
            `/api/dockyard/workstreams/${encodeURIComponent(wsOrgId)}`,
          );
          assert(detail.ok, `Carol GET workstream detail failed (${detail.status})`);
          const syncedTask = detail.data.items.find((i) => i.id === createdTask.data.item.id);
          assert(
            syncedTask?.status === "done",
            `Expected task status "done", got ${String(syncedTask?.status)}`,
          );
          const syncedNote = detail.data.items.find((i) => i.body === bobNote);
          assert(
            syncedNote?.author.displayName === "Bob Rivera",
            `Expected note attributed to Bob Rivera, got ${String(syncedNote?.author.displayName)}`,
          );
        },
      ),
    });

    suiteResults.push({
      name: "3. Live peer presence deduplication & same-user multi-session ref-counting",
      status: await runSuite(
        "3. Live peer presence deduplication & same-user multi-session ref-counting",
        async () => {
          if (!wsOrgId) {
            const res = await alice1.apiJson<WorkstreamSummaryResponse>(
              "/api/dockyard/workstreams",
              { method: "POST", body: { title: wsOrgTitle, goal: "Presence test" } },
            );
            assert(res.ok, "Failed to create presence workstream");
            wsOrgId = res.data.workstream.id;
          }

          // All 4 sessions (including BOTH alice-1 and alice-2) open the same workstream
          await Promise.all([
            openWorkstream(alice1, harness.cloudOrigin, wsOrgId),
            openWorkstream(alice2, harness.cloudOrigin, wsOrgId),
            openWorkstream(bob, harness.cloudOrigin, wsOrgId),
            openWorkstream(carol, harness.cloudOrigin, wsOrgId),
          ]);

          // Bob should see Alice Chen ONCE (deduplicated across alice-1 & alice-2) AND Carol Patel
          await waitUntil(
            "bob sees Alice Chen (1x) and Carol Patel present",
            async () => {
              const aliceCount = await countFollowButtons(bob, "Alice Chen");
              const carolCount = await countFollowButtons(bob, "Carol Patel");
              return aliceCount === 1 && carolCount === 1;
            },
            15_000,
          );

          // Navigate alice-1 away while alice-2 stays on wsOrgId:
          // Bob MUST STILL see Alice Chen present!
          await alice1.page.goto(`${harness.cloudOrigin}/`, { waitUntil: "domcontentloaded" });
          await waitUntil(
            "alice-1 left workstream while alice-2 stays",
            async () => !alice1.page.url().includes(wsOrgId),
            10_000,
          );
          // Give live presence throttle (250ms) plenty of time to settle, then verify Alice is STILL present
          await new Promise((r) => setTimeout(r, 900));
          const stillPresentCount = await countFollowButtons(bob, "Alice Chen");
          assert(
            stillPresentCount === 1,
            `Expected Alice Chen to remain present while alice-2 stays on workstream, got ${stillPresentCount}`,
          );

          // Now navigate alice-2 away too: Alice Chen should leave Bob's workstream presence
          await alice2.page.goto(`${harness.cloudOrigin}/`, { waitUntil: "domcontentloaded" });
          await waitUntil(
            "Alice Chen leaves Bob's workstream presence after BOTH alice sessions leave",
            async () => (await countFollowButtons(bob, "Alice Chen")) === 0,
            15_000,
          );
        },
      ),
    });

    suiteResults.push({
      name: "4. Follow Mode drives live navigation across browser sessions",
      status: await runSuite(
        "4. Follow Mode drives live navigation across browser sessions",
        async () => {
          if (!wsOrgId) {
            const r = await alice1.apiJson<WorkstreamSummaryResponse>("/api/dockyard/workstreams", {
              method: "POST",
              body: { title: wsOrgTitle, goal: "Follow A" },
            });
            wsOrgId = r.data.workstream.id;
          }
          if (!wsTeamId) {
            const r = await alice1.apiJson<WorkstreamSummaryResponse>("/api/dockyard/workstreams", {
              method: "POST",
              body: { title: wsTeamTitle, goal: "Follow B", teamSlug: "core-eng" },
            });
            wsTeamId = r.data.workstream.id;
          }

          await Promise.all([
            openWorkstream(alice1, harness.cloudOrigin, wsOrgId),
            openWorkstream(bob, harness.cloudOrigin, wsOrgId),
          ]);

          // Bob clicks "Follow Alice Chen"
          const followAliceBtn = bob.page.locator('button[aria-label="Follow Alice Chen"]').first();
          await followAliceBtn.waitFor({ state: "visible", timeout: 15_000 });
          await followAliceBtn.click();

          await bob.page
            .locator('button[aria-label="Stop following Alice Chen"]')
            .first()
            .waitFor({ state: "visible", timeout: 10_000 });

          // Alice navigates to the second workstream -> Bob's browser MUST follow automatically!
          await openWorkstream(alice1, harness.cloudOrigin, wsTeamId);
          await waitUntil(
            `Bob automatically followed Alice to /workstreams/${wsTeamId}`,
            async () => bob.page.url().includes(`/workstreams/${wsTeamId}`),
            15_000,
          );

          // Bob unfollows Alice -> Alice navigates back -> Bob MUST stay on wsTeamId
          const unfollowBtn = bob.page
            .locator('button[aria-label="Stop following Alice Chen"]')
            .first();
          await unfollowBtn.waitFor({ state: "visible", timeout: 10_000 });
          await unfollowBtn.click();

          await openWorkstream(alice1, harness.cloudOrigin, wsOrgId);
          await new Promise((r) => setTimeout(r, 1000));
          assert(
            bob.page.url().includes(`/workstreams/${wsTeamId}`),
            `Bob should stay on ${wsTeamId} after unfollowing, got ${bob.page.url()}`,
          );
        },
      ),
    });

    suiteResults.push({
      name: "5. User-owned thread access controls (private / org_view / team / collaborators)",
      status: await runSuite(
        "5. User-owned thread access controls (private / org_view / team / collaborators)",
        async () => {
          const aliceCtx =
            aliceCtxRef.value ??
            (await alice1.apiJson<ContextResponse>("/api/dockyard/context")).data;
          const bobCtx =
            bobCtxRef.value ?? (await bob.apiJson<ContextResponse>("/api/dockyard/context")).data;
          const carolCtx =
            carolCtxRef.value ??
            (await carol.apiJson<ContextResponse>("/api/dockyard/context")).data;
          const coreEngTeam = aliceCtx.teams.find((t) => t.slug === "core-eng");
          assert(coreEngTeam?.teamId, "core-eng team with teamId must exist in acme org");

          // Register an Alice-owned thread in OrgDO with default org_view access
          const threadId = `thr_e2e_${runSuffix}_${Math.random().toString(36).slice(2, 8)}`;
          const registerRes = await alice1.apiJson<ThreadAccessSummaryResponse>(
            `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            {
              method: "PUT",
              body: { accessMode: "org_view" },
            },
          );
          assert(
            registerRes.ok && registerRes.data.access?.myRole === "owner",
            `Expected Alice thread access registration to succeed (${registerRes.status}): ${JSON.stringify(registerRes.data)}`,
          );

          // Default accessMode is org_view: Alice (both sessions) = owner, Bob & Carol = view
          const [a1Init, a2Init, bInit, cInit] = await Promise.all([
            alice1.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
            alice2.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
            bob.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
            carol.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
          ]);
          assert(
            a1Init.ok && a1Init.data.access?.myRole === "owner",
            `alice-1 should own the thread (status=${a1Init.status}, data=${JSON.stringify(a1Init.data)})`,
          );
          assert(
            a2Init.ok && a2Init.data.access?.myRole === "owner",
            "alice-2 should also own the thread",
          );
          assert(bInit.ok && bInit.data.access?.myRole === "view", "bob should default to view");
          assert(cInit.ok && cInit.data.access?.myRole === "view", "carol should default to view");

          // Non-owner Bob cannot mutate Alice's thread access
          const bobMutate = await bob.apiJson(
            `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            { method: "PUT", body: { accessMode: "private" } },
          );
          assert(
            bobMutate.status === 403,
            `Expected 403 for Bob mutating access, got ${bobMutate.status}`,
          );

          // Switch to private: Bob & Carol lose access (404 masked), Alice-1 & Alice-2 keep owner
          const setPrivate = await alice1.apiJson<ThreadAccessSummaryResponse>(
            `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            { method: "PUT", body: { accessMode: "private" } },
          );
          assert(
            setPrivate.ok && setPrivate.data.access?.accessMode === "private",
            "set private failed",
          );

          const [a2Priv, bPriv, cPriv] = await Promise.all([
            alice2.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
            bob.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
            carol.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
          ]);
          assert(
            a2Priv.ok && a2Priv.data.access?.myRole === "owner",
            "alice-2 retains owner on private",
          );
          assert(
            bPriv.status === 404 || bPriv.status === 403 || bPriv.data?.access?.myRole === "none",
            `bob must be blocked on private thread (status=${bPriv.status})`,
          );
          assert(
            cPriv.status === 404 || cPriv.status === 403 || cPriv.data?.access?.myRole === "none",
            `carol must be blocked on private thread (status=${cPriv.status})`,
          );

          // Grant core-eng team collaborator access on org_view: Bob (core-eng) gets collaborate, Carol (design only) stays view
          const setTeam = await alice1.apiJson<ThreadAccessSummaryResponse>(
            `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            {
              method: "PUT",
              body: { accessMode: "org_view", collaboratorTeamIds: [coreEngTeam.teamId] },
            },
          );
          assert(
            setTeam.ok && setTeam.data.access?.accessMode === "org_view",
            "set team collaborator access failed",
          );

          const [bTeam, cTeam] = await Promise.all([
            bob.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
            carol.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
          ]);
          assert(
            bTeam.ok && bTeam.data.access?.myRole === "collaborate",
            `bob in core-eng must get collaborate access, got ${JSON.stringify(bTeam.data)}`,
          );
          assert(
            cTeam.ok && cTeam.data.access?.myRole === "view",
            `carol outside core-eng must stay view, got ${JSON.stringify(cTeam.data)}`,
          );

          // Add Bob as explicit collaborator on org_view: Bob upgrades to collaborate, Carol = view
          assert(bobCtx.user.userId, "bob userId must be present");
          const setCollab = await alice1.apiJson<ThreadAccessSummaryResponse>(
            `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            {
              method: "PUT",
              body: {
                accessMode: "org_view",
                collaboratorUserIds: [bobCtx.user.userId],
                collaboratorTeamIds: [],
              },
            },
          );
          assert(setCollab.ok, "grant collaborator failed");

          const [bCollab, cCollab] = await Promise.all([
            bob.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
            carol.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            ),
          ]);
          assert(
            bCollab.ok && bCollab.data.access?.myRole === "collaborate",
            `bob should upgrade to collaborate, got ${JSON.stringify(bCollab.data)}`,
          );
          assert(
            cCollab.ok && cCollab.data.access?.myRole === "view",
            `carol (${carolCtx.user.login}) should remain view, got ${JSON.stringify(cCollab.data)}`,
          );

          // Revoke Bob collaborator -> Bob downgrades back to view
          const revokeCollab = await alice1.apiJson<ThreadAccessSummaryResponse>(
            `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
            { method: "PUT", body: { accessMode: "org_view", collaboratorUserIds: [] } },
          );
          assert(revokeCollab.ok, "revoke collaborator failed");
          const bAfter = await bob.apiJson<ThreadAccessSummaryResponse>(
            `/api/dockyard/threads/${encodeURIComponent(threadId)}/access`,
          );
          assert(
            bAfter.ok && bAfter.data.access?.myRole === "view",
            "bob must downgrade back to view",
          );
        },
      ),
    });

    let aliceLaptop: LocalLaptopInstance | null = null;
    let aliceLaptopEnvId = "";
    let aliceLaptopThreadId = "";
    suiteResults.push({
      name: "6. Local-machine laptop startup gate, website approval & unified org switching",
      status: await runSuite(
        "6. Local-machine laptop startup gate, website approval & unified org switching",
        async () => {
          const laptop = await harness.startLocalLaptop("alice");
          aliceLaptop = laptop;

          // 1. Fresh local laptop MUST show the non-dismissible startup login gate
          const gate = laptop.page.locator('[data-dockyard-startup-gate="true"]');
          await gate.waitFor({ state: "visible", timeout: 25_000 });
          const gateText = await gate.innerText();
          assert(
            gateText.includes("Sign in to Dockyard 7"),
            `Expected startup gate heading, got ${JSON.stringify(gateText)}`,
          );

          // 2-4. Signing in from the gate goes through the website and unlocks the laptop.
          await linkLaptop(harness, alice1, laptop);

          // 5. Verify DOCKYARD 7 wordmark AND unified bottom-left org switcher + live workstreams on the local laptop!
          const sidebarText = await laptop.page
            .locator('[aria-label="Threads"]')
            .first()
            .innerText();
          assert(
            sidebarText.includes("DOCKYARD 7"),
            `Expected local sidebar wordmark "DOCKYARD 7", got ${JSON.stringify(sidebarText.slice(0, 160))}`,
          );

          const unifiedSwitcher = laptop.page.locator('[data-dockyard-org-switcher="true"]');
          await unifiedSwitcher.waitFor({ state: "visible", timeout: 20_000 });
          await waitUntil(
            "local laptop bottom-left switcher displays Alice Chen and acme org",
            async () => {
              const text = await unifiedSwitcher.innerText();
              return text.includes("Alice Chen") && text.toLowerCase().includes("acme");
            },
            15_000,
          );

          // Local laptop MUST stream the org's Workstreams live via the local server WS proxy!
          if (wsOrgTitle) {
            await waitUntil(
              `local laptop sees "${wsOrgTitle}" live in sidebar`,
              async () =>
                (
                  await laptop.page
                    .locator('[aria-label="Threads"]')
                    .first()
                    .innerText({ timeout: 2_000 })
                ).includes(wsOrgTitle),
              15_000,
            );
          }

          // Switch org in-place on the local laptop (acme -> Alice personal -> back to acme) without page reload!
          await unifiedSwitcher.locator("button").first().click();
          const personalOrgItem = laptop.page
            .locator('[role="menuitem"]:has-text("Personal")')
            .first();
          await personalOrgItem.waitFor({ state: "visible", timeout: 10_000 });
          await personalOrgItem.click();
          await waitUntil(
            "local laptop switched org to personal workspace in-place",
            async () => !(await unifiedSwitcher.innerText()).toLowerCase().includes("acme"),
            15_000,
          );

          await unifiedSwitcher.locator("button").first().click();
          const acmeOrgItem = laptop.page
            .locator('[role="menuitem"]:has-text("Acme Labs")')
            .first();
          await acmeOrgItem.waitFor({ state: "visible", timeout: 10_000 });
          await acmeOrgItem.click();
          await waitUntil(
            "local laptop switched back to acme org in-place",
            async () => (await unifiedSwitcher.innerText()).toLowerCase().includes("acme"),
            15_000,
          );

          // 6. Verify Alice's cloud session sees the linked laptop Online under Settings → Environments
          await alice1.page.goto(`${harness.cloudOrigin}/settings/connections`, {
            waitUntil: "domcontentloaded",
          });
          await waitUntil(
            "alice-1 Settings -> Environments lists the linked laptop Online",
            async () => {
              const text = await alice1.page.locator("body").innerText();
              return text.includes("Online") && text.includes("Unlink");
            },
            20_000,
          );
        },
      ),
    });

    suiteResults.push({
      name: "7. Live cross-user MachineDO streaming, co-prompting with collaborator framing, revocation & sign-out",
      status: await runSuite(
        "7. Live cross-user MachineDO streaming, co-prompting with collaborator framing, revocation & sign-out",
        async () => {
          assert(aliceLaptop, "Alice's linked local laptop from Suite 6 is required");
          const laptop = aliceLaptop;

          // 1. Alice starts a real thread on her local laptop using Replay (dev)
          const startWithoutProject = laptop.page
            .locator('button:has-text("Start without a project")')
            .first();
          await startWithoutProject.waitFor({ state: "visible", timeout: 15_000 });
          await startWithoutProject.click();

          const ownerPrompt = `Audit checkout payment retries ${runSuffix}`;
          const composer = laptop.page.locator('[contenteditable="true"]').first();
          await composer.waitFor({ state: "visible", timeout: 15_000 });
          await composer.click();
          await laptop.page.keyboard.type(ownerPrompt);
          await laptop.page.keyboard.press("Enter");

          const { envId: aliceEnvId, threadId: aliceThreadId } = await waitUntil(
            "Alice's local laptop created and navigated to the new thread",
            async () => {
              const parsed = new URL(laptop.page.url());
              const match = /^\/([^/]+)\/([^/]+)$/.exec(parsed.pathname);
              if (!match?.[1] || !match?.[2]) return false;
              const envId = decodeURIComponent(match[1]);
              const threadId = decodeURIComponent(match[2]);
              if (envId === "draft" || envId === "workstreams" || envId === "settings") {
                return false;
              }
              return { envId, threadId };
            },
            20_000,
          );

          aliceLaptopEnvId = aliceEnvId;
          aliceLaptopThreadId = aliceThreadId;

          await waitUntil(
            "Alice's local thread displays her prompt",
            async () => (await laptop.page.locator("body").innerText()).includes(ownerPrompt),
            15_000,
          );

          // 2. Share thread as Org: View via Alice's session
          const shareView = await alice1.apiJson<ThreadAccessSummaryResponse>(
            `/api/dockyard/threads/${encodeURIComponent(aliceThreadId)}/access`,
            {
              method: "PUT",
              body: { environmentId: aliceEnvId, accessMode: "org_view" },
            },
          );
          assert(
            shareView.ok && shareView.data.access?.accessMode === "org_view",
            `Failed to set org_view on Alice's laptop thread (${shareView.status})`,
          );

          // 3. Bob opens Alice's shared thread link directly -> streams LIVE from Alice's laptop via MachineDO!
          const sharedUrl = `${harness.cloudOrigin}/${encodeURIComponent(aliceEnvId)}/${encodeURIComponent(aliceThreadId)}`;
          await bob.page.goto(sharedUrl, { waitUntil: "domcontentloaded" });

          await waitUntil(
            "Bob's SharedThreadView streams Alice's prompt live with read-only bar",
            async () => {
              const body = await bob.page.locator("body").innerText();
              const hasReadOnly = await bob.page
                .locator('[data-shared-thread-readonly="true"]')
                .isVisible()
                .catch(() => false);
              return body.includes(ownerPrompt) && hasReadOnly;
            },
            25_000,
          );

          // Alice's local laptop MUST see Bob Rivera live in her thread multiplayer bar!
          await waitUntil(
            "Alice's local laptop sees Bob Rivera live on her thread",
            async () => {
              const bar = laptop.page.locator('[data-thread-multiplayer-bar="true"]');
              const count = await bar.locator('button[aria-label*="Bob Rivera"]').count();
              return count >= 1;
            },
            15_000,
          );

          // Direct prompt POST from Bob while in org_view MUST be rejected with 403!
          const blockedPrompt = await bob.apiJson(
            `/api/dockyard/threads/${encodeURIComponent(aliceThreadId)}/prompt`,
            {
              method: "POST",
              body: { environmentId: aliceEnvId, text: "Should be blocked in view-only mode" },
            },
          );
          assert(
            blockedPrompt.status === 403,
            `Expected 403 for view-only prompt, got ${blockedPrompt.status}`,
          );

          // 4. Alice upgrades thread access to Org: Suggest (org_collaborate) -> Bob's suggestion composer unlocks LIVE without reload!
          const shareSuggest = await alice1.apiJson<ThreadAccessSummaryResponse>(
            `/api/dockyard/threads/${encodeURIComponent(aliceThreadId)}/access`,
            {
              method: "PUT",
              body: { environmentId: aliceEnvId, accessMode: "org_collaborate" },
            },
          );
          assert(
            shareSuggest.ok && shareSuggest.data.access?.accessMode === "org_collaborate",
            `Failed to upgrade thread to org_collaborate (${shareSuggest.status})`,
          );

          // Even with Can suggest access, direct POST /prompt from non-owner Bob MUST still be rejected with 403!
          const blockedNonOwnerPrompt = await bob.apiJson(
            `/api/dockyard/threads/${encodeURIComponent(aliceThreadId)}/prompt`,
            {
              method: "POST",
              body: {
                environmentId: aliceEnvId,
                text: "Non-owner direct execution must be blocked",
              },
            },
          );
          assert(
            blockedNonOwnerPrompt.status === 403,
            `Expected 403 for non-owner direct prompt even with suggest access, got ${blockedNonOwnerPrompt.status}`,
          );

          const suggestionComposer = bob.page.locator(
            '[data-shared-thread-suggestion-composer="true"]',
          );
          await suggestionComposer.waitFor({ state: "visible", timeout: 15_000 });

          // 5. Bob submits Prompt Suggestion #1 -> appears live in Alice's laptop tray -> Alice sends in 1 click as herself!
          const suggestedPrompt1 = `Also verify Stripe webhook signature headers ${runSuffix}`;
          const suggestionTextarea = suggestionComposer.locator("textarea").first();
          await suggestionTextarea.click();
          await suggestionTextarea.fill(suggestedPrompt1);
          const [suggestRes1] = await Promise.all([
            bob.page.waitForResponse(
              (res) =>
                res
                  .url()
                  .includes(
                    `/api/dockyard/threads/${encodeURIComponent(aliceThreadId)}/suggestions`,
                  ) && res.request().method() === "POST",
              { timeout: 15_000 },
            ),
            suggestionTextarea.press("Enter"),
          ]);
          const suggestBody1 = await suggestRes1.text();
          assert(
            suggestRes1.ok(),
            `Bob prompt suggestion #1 POST failed (${suggestRes1.status()}): ${suggestBody1}`,
          );

          // Suggestion #1 appears live in Alice's local MacBook tray above her composer!
          const aliceTray = laptop.page.locator('[data-thread-prompt-suggestions="true"]');
          await aliceTray.waitFor({ state: "visible", timeout: 15_000 });
          await waitUntil(
            "Alice's local laptop tray displays Bob's suggested prompt",
            async () => (await aliceTray.innerText()).includes(suggestedPrompt1),
            15_000,
          );

          // Alice clicks 1-click Send -> dispatched as Alice herself (no collaborator prefix) & streams live to Bob!
          await aliceTray.locator('[data-suggestion-send="true"]').first().click();
          await aliceTray.waitFor({ state: "hidden", timeout: 15_000 });

          await waitUntil(
            "Both Alice's laptop and Bob's SharedThreadView show the 1-click sent prompt",
            async () =>
              (await laptop.page.locator("body").innerText()).includes(suggestedPrompt1) &&
              (await bob.page.locator("body").innerText()).includes(suggestedPrompt1),
            20_000,
          );

          // Verify SQLite stores the turn cleanly as Alice herself with ZERO collaborator framing prefix!
          const sqlitePath = NodePath.join(laptop.homeDir, "userdata", "statev2.sqlite");
          const db = new NodeSqlite.DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const rows = db
              .prepare(
                "SELECT payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ? AND role = 'user'",
              )
              .all(aliceThreadId) as Array<{ payload_json: string }>;
            const parsedMessages = rows.map(
              (r) =>
                JSON.parse(r.payload_json) as {
                  text: string;
                  context?: { author?: { displayName?: string } };
                },
            );
            const sentMsg = parsedMessages.find((m) => m.text.includes(suggestedPrompt1));
            assert(sentMsg, `Expected Alice's sent suggestion stored in statev2.sqlite`);
            assert(
              sentMsg.text.trim() === suggestedPrompt1 &&
                !sentMsg.text.includes("[Collaborator message from"),
              `Expected clean owner-authored prompt text without collaborator prefix, got: ${JSON.stringify(sentMsg.text)}`,
            );
          } finally {
            db.close();
          }

          // 5b. Bob submits Prompt Suggestion #2 -> Alice edits it inline before sending -> edited prompt is dispatched as Alice!
          const suggestedPrompt2 = `Check retry backoff ${runSuffix}`;
          const editedPrompt2 = `Check retry backoff and exponential jitter ${runSuffix}`;
          await suggestionTextarea.click();
          await suggestionTextarea.fill(suggestedPrompt2);
          await suggestionTextarea.press("Enter");

          await aliceTray.waitFor({ state: "visible", timeout: 15_000 });
          await aliceTray.locator('[data-suggestion-edit="true"]').first().click();
          const editTextarea = aliceTray.locator("textarea").first();
          await editTextarea.waitFor({ state: "visible", timeout: 10_000 });
          await editTextarea.fill(editedPrompt2);
          await aliceTray.locator('[data-suggestion-edit-send="true"]').first().click();
          await aliceTray.waitFor({ state: "hidden", timeout: 15_000 });

          await waitUntil(
            "Both screens display Alice's edited version of Suggestion #2",
            async () =>
              (await laptop.page.locator("body").innerText()).includes(editedPrompt2) &&
              (await bob.page.locator("body").innerText()).includes(editedPrompt2),
            20_000,
          );

          // 6. Alice flips thread back to Private -> MachineDO immediately disconnects Bob!
          const revokePrivate = await alice1.apiJson<ThreadAccessSummaryResponse>(
            `/api/dockyard/threads/${encodeURIComponent(aliceThreadId)}/access`,
            {
              method: "PUT",
              body: { environmentId: aliceEnvId, accessMode: "private" },
            },
          );
          assert(revokePrivate.ok, `Failed to revoke thread to private (${revokePrivate.status})`);

          await suggestionComposer.waitFor({ state: "hidden", timeout: 15_000 });
          await waitUntil(
            "Bob's SharedThreadView shows revoked/unavailable state immediately",
            async () => {
              const text = (await bob.page.locator("body").innerText()).toLowerCase();
              return (
                text.includes("revoked") ||
                text.includes("no longer") ||
                text.includes("unavailable") ||
                text.includes("access")
              );
            },
            15_000,
          );
        },
      ),
    });

    suiteResults.push({
      name: "8. Universal @mentions, Workstream participants, private-thread Add & notify, live inbox & sign-out",
      status: await runSuite(
        "8. Universal @mentions, Workstream participants, private-thread Add & notify, live inbox & sign-out",
        async () => {
          assert(
            aliceLaptop && aliceLaptopEnvId && aliceLaptopThreadId,
            "Suite 7 laptop state required",
          );
          const laptop = aliceLaptop;

          // 1. Workstream @mention autocomplete, live notification, rich pill & Slack-style "Add to workstream"
          // Ensure Carol is away from wsOrgId (on home) so the mention isn't auto-read as an active-view mention.
          await carol.page.goto(`${harness.cloudOrigin}/`, { waitUntil: "domcontentloaded" });
          await openWorkstream(alice1, harness.cloudOrigin, wsOrgId);
          await alice1.page.locator('[role="tab"]:has-text("Notes")').first().click();

          // Type "@car" in Workstream note body -> floating mention menu pops up -> Enter inserts "@carol "
          const noteBody = alice1.page.locator("textarea").first();
          await noteBody.waitFor({ state: "visible", timeout: 10_000 });
          await noteBody.click();
          await alice1.page.keyboard.type("@car");

          const mentionMenu = alice1.page.locator('[data-mention-menu="true"]');
          await mentionMenu.waitFor({ state: "visible", timeout: 10_000 });
          const menuText = await mentionMenu.innerText();
          assert(
            menuText.includes("Carol Patel") && menuText.includes("@carol"),
            `Expected Carol Patel (@carol) in Workstream mention menu, got: ${menuText}`,
          );
          await alice1.page.keyboard.press("Enter");
          const wsMentionSnippet = `please review checkout copy ${runSuffix}`;
          await alice1.page.keyboard.type(wsMentionSnippet);

          const postNoteBtn = alice1.page
            .locator('button[type="submit"]')
            .filter({ hasText: /Post|Add/i })
            .first();
          const [notePostRes] = await Promise.all([
            alice1.page.waitForResponse(
              (res) =>
                res
                  .url()
                  .includes(`/api/dockyard/workstreams/${encodeURIComponent(wsOrgId)}/items`) &&
                res.request().method() === "POST",
              { timeout: 10_000 },
            ),
            postNoteBtn.click(),
          ]);
          assert(
            notePostRes.ok(),
            `Post note failed (${notePostRes.status()}): ${await notePostRes.text()}`,
          );

          // Rich inline mention pill renders on the Workstream note
          await waitUntil(
            "Workstream note renders rich @mention pill for Carol",
            async () => {
              const pills = alice1.page.locator('[data-mention-pill="true"]');
              const count = await pills.count();
              if (count === 0) return false;
              const body = await alice1.page.locator("body").innerText();
              return body.includes(wsMentionSnippet);
            },
            15_000,
          );

          // Carol immediately receives a live mention notification in her sidebar Mentions Inbox!
          const carolUnreadBadge = carol.page.locator('[data-mentions-unread-badge="true"]');
          await waitUntil(
            "Carol's Mentions Inbox badge shows unread mention live",
            async () => {
              const text = await carolUnreadBadge.innerText().catch(() => "");
              return /\b[1-9]\d*\b/.test(text);
            },
            15_000,
          );

          // Alice sees Slack-style UninvitedMentionsBanner ("Add to workstream") because Carol isn't a participant yet!
          const wsUninvitedBanner = alice1.page.locator('[data-uninvited-mentions-banner="true"]');
          await wsUninvitedBanner.waitFor({ state: "visible", timeout: 10_000 });
          await wsUninvitedBanner.locator("button").filter({ hasText: /Add/i }).first().click();
          await wsUninvitedBanner.waitFor({ state: "hidden", timeout: 10_000 });

          // Verify Carol is now persisted in Workstream participantUserIds!
          const wsAfterAdd = await alice1.apiJson<{
            workstream: { participantUserIds?: ReadonlyArray<string> };
          }>(`/api/dockyard/workstreams/${encodeURIComponent(wsOrgId)}`);
          assert(
            wsAfterAdd.ok &&
              Boolean(carolCtxRef.value?.user.userId) &&
              wsAfterAdd.data.workstream.participantUserIds?.includes(
                carolCtxRef.value!.user.userId,
              ),
            `Expected Carol in workstream participantUserIds, got: ${JSON.stringify(wsAfterAdd.data)}`,
          );

          // 2. Private thread @mention protection + Slack-style "Add & notify" on Alice's real local laptop!
          // Move Bob to home page first and clear any earlier mentions
          await bob.apiJson("/api/dockyard/mentions/read", {
            method: "POST",
            body: { all: true },
          });
          await bob.page.goto(`${harness.cloudOrigin}/`, { waitUntil: "domcontentloaded" });

          // Alice's thread is currently Private (from end of Suite 7). Alice tags @bob in her main chat composer!
          const localComposer = laptop.page.locator('[contenteditable="true"]').first();
          await localComposer.waitFor({ state: "visible", timeout: 15_000 });
          await localComposer.click();
          const privateThreadMentionText = `@bob please inspect private retry guard ${runSuffix}`;
          await laptop.page.keyboard.type(privateThreadMentionText);
          await laptop.page.keyboard.press("Enter");

          // Alice's local laptop MUST show the Slack-style UninvitedMentionsBanner ("Add & notify")
          const threadBanner = laptop.page.locator('[data-uninvited-mentions-banner="true"]');
          await threadBanner.waitFor({ state: "visible", timeout: 15_000 });

          // Before Alice confirms, Bob MUST NOT have received a leaked mention notification!
          const bobMentionsBefore = await bob.apiJson<{
            mentions: ReadonlyArray<{ snippet: string }>;
            unreadCount: number;
          }>("/api/dockyard/mentions");
          assert(
            bobMentionsBefore.ok &&
              !bobMentionsBefore.data.mentions.some((m) =>
                m.snippet.includes(`private retry guard ${runSuffix}`),
              ),
            "Private thread mention MUST NOT notify Bob before owner confirms Add & notify",
          );

          // Alice clicks "Add & notify" -> keeps thread Private, adds Bob as collaborator, notifies Bob live!
          await threadBanner.locator("button").filter({ hasText: /Add/i }).first().click();
          await threadBanner.waitFor({ state: "hidden", timeout: 15_000 });

          // Verify thread stayed private while granting Bob collaborate access (and keeping Carol out!)
          const [bobAccessAfter, carolAccessAfter] = await Promise.all([
            bob.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(aliceLaptopThreadId)}/access`,
            ),
            carol.apiJson<ThreadAccessSummaryResponse>(
              `/api/dockyard/threads/${encodeURIComponent(aliceLaptopThreadId)}/access`,
            ),
          ]);
          assert(
            bobAccessAfter.ok &&
              bobAccessAfter.data.access?.accessMode === "private" &&
              bobAccessAfter.data.access?.myRole === "collaborate",
            `Expected Bob to gain collaborate on private thread, got: ${JSON.stringify(bobAccessAfter.data)}`,
          );
          assert(
            carolAccessAfter.status === 404 || carolAccessAfter.data?.access?.myRole === "none",
            `Carol must still be blocked on private thread, got status=${carolAccessAfter.status}`,
          );

          // Bob's Mentions Inbox IMMEDIATELY lights up with the unread mention; clicking it marks read & opens Alice's live thread!
          const bobInboxTrigger = bob.page.locator('[data-mentions-inbox-trigger="true"]');
          const bobUnreadBadge = bob.page.locator('[data-mentions-unread-badge="true"]');
          await waitUntil(
            "Bob's Mentions Inbox shows unread badge live",
            async () => /\b[1-9]\d*\b/.test(await bobUnreadBadge.innerText().catch(() => "")),
            15_000,
          );
          await bobInboxTrigger.click();
          const bobInboxPopover = bob.page.locator('[data-mentions-inbox-popover="true"]');
          await bobInboxPopover.waitFor({ state: "visible", timeout: 10_000 });
          const mentionRow = bobInboxPopover
            .locator("button")
            .filter({ hasText: `private retry guard ${runSuffix}` })
            .first();
          await mentionRow.waitFor({ state: "visible", timeout: 10_000 });
          await mentionRow.click();

          // Clicking the mention navigates Bob straight into Alice's live SharedThreadView with Suggestion Composer!
          await bob.page
            .locator('[data-shared-thread-suggestion-composer="true"]')
            .waitFor({ state: "visible", timeout: 20_000 });

          // Rich @mention pill renders inside the actual chat message bubble on BOTH Alice's laptop and Bob's SharedThreadView!
          await waitUntil(
            "Rich @mention pill renders inside user chat bubble",
            async () =>
              (await laptop.page
                .locator('[data-user-message-body="true"] [data-mention-pill="true"]')
                .count()) >= 1 &&
              (await bob.page
                .locator('[data-user-message-body="true"] [data-mention-pill="true"]')
                .count()) >= 1,
            15_000,
          );

          // 3. Carol hits Alice's private thread -> immediate Private thread state -> Request access -> Alice approves live -> Carol unlocks & Leaves cleanly!
          const sharedThreadUrl = `${harness.cloudOrigin}/${encodeURIComponent(aliceLaptopEnvId)}/${encodeURIComponent(aliceLaptopThreadId)}`;
          await carol.page.goto(sharedThreadUrl, { waitUntil: "domcontentloaded" });
          const privateState = carol.page.locator('[data-shared-thread-private="true"]');
          await privateState.waitFor({ state: "visible", timeout: 15_000 });
          await privateState.locator('button:has-text("Request access")').click();
          await waitUntil(
            "Carol sees Access requested",
            async () => (await carol.page.locator("body").innerText()).includes("Access requested"),
            10_000,
          );

          // Alice receives the live access request in her local laptop inbox and clicks Approve!
          const aliceInboxTrigger = laptop.page.locator('[data-mentions-inbox-trigger="true"]');
          const aliceUnreadBadge = laptop.page.locator('[data-mentions-unread-badge="true"]');
          await waitUntil(
            "Alice's laptop inbox shows incoming access request badge",
            async () => /\b[1-9]\d*\b/.test(await aliceUnreadBadge.innerText().catch(() => "")),
            12_000,
          );
          await aliceInboxTrigger.click();
          const aliceInboxPopover = laptop.page.locator('[data-mentions-inbox-popover="true"]');
          await aliceInboxPopover.waitFor({ state: "visible", timeout: 10_000 });
          await aliceInboxPopover.locator('button:has-text("Approve")').first().click();

          // Carol's private-thread screen unlocks LIVE straight into the Suggestion Composer without reload!
          await carol.page
            .locator('[data-shared-thread-suggestion-composer="true"]')
            .waitFor({ state: "visible", timeout: 20_000 });

          // Carol clicks Leave thread -> popover closes & renders calm "You left this thread" state!
          await carol.page
            .locator('[data-shared-thread-view="true"] header button')
            .filter({ hasText: /\d+/ })
            .first()
            .click();
          await carol.page.locator('button:has-text("Leave thread")').first().click();
          await carol.page
            .locator('[data-shared-thread-left="true"]')
            .waitFor({ state: "visible", timeout: 10_000 });

          // 3b. Link Alice's thread to wsOrgId -> clickable Workstream chip appears LIVE on both Alice's laptop & Bob's SharedThreadView!
          const linkWsRes = await alice1.apiJson(
            `/api/dockyard/workstreams/${encodeURIComponent(wsOrgId)}/threads`,
            {
              method: "POST",
              body: {
                threadId: aliceLaptopThreadId,
                environmentId: aliceLaptopEnvId,
                title: `Audit checkout payment retries ${runSuffix}`,
              },
            },
          );
          assert(linkWsRes.ok, `Linking thread to workstream failed (${linkWsRes.status})`);
          await waitUntil(
            "Both Alice's laptop and Bob's SharedThreadView render live Workstream chip",
            async () => {
              const aliceChip = await laptop.page
                .locator('[data-thread-workstream-chip="true"]')
                .first()
                .innerText()
                .catch(() => "");
              const bobChip = await bob.page
                .locator('[data-thread-workstream-chip="true"]')
                .first()
                .innerText()
                .catch(() => "");
              return aliceChip.includes(wsOrgTitle) && bobChip.includes(wsOrgTitle);
            },
            15_000,
          );

          // 3c. Cmd+K Command Palette on Bob finds the Workstream immediately!
          await bob.page.keyboard.press("ControlOrMeta+k");
          const paletteDialog = bob.page.locator('[role="dialog"]').last();
          await paletteDialog.waitFor({ state: "visible", timeout: 10_000 });
          const paletteInput = paletteDialog.locator("input").first();
          await paletteInput.fill(wsOrgTitle);
          await waitUntil(
            "Cmd+K search surfaces matching Workstream",
            async () => (await paletteDialog.innerText().catch(() => "")).includes(wsOrgTitle),
            10_000,
          );
          await bob.page.keyboard.press("Escape");

          // 4. Sign out from the local laptop's bottom-left account menu -> startup gate MUST re-appear!
          const unifiedSwitcher = laptop.page.locator('[data-dockyard-org-switcher="true"]');
          const gate = laptop.page.locator('[data-dockyard-startup-gate="true"]');
          await unifiedSwitcher.locator("button").first().click();
          const signOutItem = laptop.page.locator('[role="menuitem"]:has-text("Sign out")').first();
          await signOutItem.waitFor({ state: "visible", timeout: 10_000 });
          await signOutItem.click();

          await gate.waitFor({ state: "visible", timeout: 15_000 });
          await unifiedSwitcher.waitFor({ state: "hidden", timeout: 10_000 });
        },
      ),
    });

    suiteResults.push({
      name: "9. Fork a teammate's shared thread onto your own laptop, from a reply and from their prompt",
      status: await runSuite(
        "9. Fork a teammate's shared thread onto your own laptop, from a reply and from their prompt",
        async () => {
          await Promise.all([alice1.switchToOrg("acme"), bob.switchToOrg("acme")]);
          const [aliceMac, bobMac] = await Promise.all([
            harness.startLocalLaptop("alice-fork"),
            harness.startLocalLaptop("bob"),
          ]);
          await Promise.all(
            (
              [
                [alice1, aliceMac],
                [bob, bobMac],
              ] as const
            ).map(async ([session, laptop]) => linkLaptop(harness, session, laptop)),
          );

          // Both laptops hold a checkout of one repository. Alice's thread works on a pushed branch.
          harness.shareRepository([aliceMac, bobMac]);
          await Promise.all([
            harness.runCli(aliceMac, ["project", "add", aliceMac.workspaceDir]),
            harness.runCli(bobMac, ["project", "add", bobMac.workspaceDir]),
          ]);
          const prompt = `Why do checkout retries double charge ${runSuffix}?`;
          const started = JSON.parse(
            await harness.runCli(aliceMac, [
              "thread",
              "start",
              aliceMac.workspaceDir,
              prompt,
              "--worktree",
              "main",
              "--branch",
              "feat/retries",
              "--wait",
              "--json",
            ]),
          ) as { threadId: string };
          const sourceThreadId = started.threadId;
          const secondPrompt = `Should each attempt reuse one key ${runSuffix}?`;
          await aliceMac.page.goto(
            `${aliceMac.url}/${encodeURIComponent(aliceMac.environmentId)}/${encodeURIComponent(sourceThreadId)}`,
            { waitUntil: "domcontentloaded" },
          );
          await sendPrompt(aliceMac, secondPrompt, "second fixture turn complete");
          const worktree = readLaptopThread(aliceMac, sourceThreadId)?.worktreePath;
          assert(worktree, "Alice's thread must run in a worktree");
          NodeFS.writeFileSync(NodePath.join(worktree, "RETRY.md"), "Use idempotency keys.\n");
          harness.git(worktree, ["add", "."]);
          harness.git(worktree, ["commit", "-m", "retry notes"]);
          harness.git(worktree, ["push", "origin", "feat/retries"]);

          // Alice keeps a page beside the thread.
          const flamingo = await startFlamingoStandIn({ board: ["Use one key per order"] });
          harness.onStop(flamingo.stop);
          const board = flamingo.pageUrl("board");
          const boardFrame = (laptop: LocalLaptopInstance) =>
            laptop.page.frameLocator('iframe[title="Retry board"]');
          await aliceMac.page.locator('button[aria-label^="Toggle right panel"]').first().click();
          await aliceMac.page.getByRole("button", { name: "Add Flamingo page…" }).click();
          await aliceMac.page.getByLabel("Address").fill(board);
          await aliceMac.page.getByLabel("Name", { exact: true }).fill("Retry board");
          await aliceMac.page.getByRole("button", { name: "Add page", exact: true }).click();
          await boardFrame(aliceMac)
            .getByText("Use one key per order")
            .waitFor({ timeout: 15_000 });

          // And a local page, which the project's own command serves from her laptop.
          NodeFS.writeFileSync(
            NodePath.join(aliceMac.workspaceDir, "t3.json"),
            JSON.stringify({
              sidePanels: [
                {
                  id: "notes",
                  name: "Notes",
                  command: `"${process.execPath}" "${NodePath.join(import.meta.dirname, "multiplayer-e2e/localPanelServer.ts")}"`,
                },
              ],
            }),
          );
          const notesFrame = (laptop: LocalLaptopInstance) =>
            laptop.page.frameLocator('iframe[title="Notes"]');
          await aliceMac.page.getByRole("button", { name: "Add panel surface" }).click();
          await aliceMac.page.getByRole("menuitem", { name: "Notes" }).click();
          await aliceMac.page.getByRole("button", { name: "Trust & launch" }).click();
          await notesFrame(aliceMac).getByText("Messages received: 1").waitFor({ timeout: 15_000 });

          const shared = await waitUntil(
            "Alice shares the thread as Org: View",
            async () => {
              const res = await alice1.apiJson<ThreadAccessSummaryResponse>(
                `/api/dockyard/threads/${encodeURIComponent(sourceThreadId)}/access`,
                {
                  method: "PUT",
                  body: { environmentId: aliceMac.environmentId, accessMode: "org_view" },
                },
              );
              return res.ok && res.data.access?.accessMode === "org_view";
            },
            20_000,
          );
          assert(shared, "Alice's thread must be shared");
          await waitUntil(
            "Alice's laptop syncs the thread and its repository",
            async () => {
              const res = await bob.apiJson<{ repository: string | null }>(
                `/api/dockyard/threads/${encodeURIComponent(sourceThreadId)}/fork-source`,
              );
              return res.ok && res.data.repository === "github.com/acme/demo-app";
            },
            20_000,
          );
          const sharedPath = `/${encodeURIComponent(aliceMac.environmentId)}/${encodeURIComponent(sourceThreadId)}`;

          // 1. In the app on their laptop, Bob forks from the agent's reply. (The website's relay client
          //    needs https to reach a laptop, so this local stack cannot start one from there.)
          await bobMac.page.goto(`${bobMac.url}${sharedPath}`, { waitUntil: "domcontentloaded" });
          // Alice's page opens beside her thread. Only Flamingo decides what Bob may change in it.
          await bobMac.page
            .getByRole("button", { name: "2 side panels" })
            .click({ timeout: 25_000 });
          await bobMac.page.getByRole("menuitem", { name: "Retry board" }).click();
          await boardFrame(bobMac).getByText("Use one key per order").waitFor({ timeout: 15_000 });
          assert(
            (await bobMac.page.getByRole("button", { name: "Remove from thread" }).count()) === 0,
            "Bob must not be offered to remove Alice's panel",
          );

          // Bob watches Alice's local page live. Nothing Bob does reaches it.
          await bobMac.page.getByRole("button", { name: "2 side panels" }).click();
          await bobMac.page.getByRole("menuitem", { name: "Notes" }).click();
          await notesFrame(bobMac).getByText("Note 1").waitFor({ timeout: 15_000 });
          await bobMac.page.locator("aside").getByText("View only").waitFor({ timeout: 5_000 });
          await notesFrame(aliceMac).getByRole("button", { name: "Add note" }).click();
          await notesFrame(bobMac).getByText("Note 2").waitFor({ timeout: 15_000 });
          await notesFrame(bobMac).getByRole("button", { name: "Add note" }).click();
          const bobPage = await (
            await bobMac.page.locator('iframe[title="Notes"]').elementHandle()
          )?.contentFrame();
          const refused = await bobPage?.evaluate(
            'fetch("/notes", { method: "POST" }).then(({ status }) => status)',
          );
          assert(refused === 403, `Bob's write must be refused, got ${refused}`);
          await notesFrame(aliceMac).getByRole("button", { name: "Add note" }).click();
          await notesFrame(bobMac).getByText("Note 3").waitFor({ timeout: 15_000 });
          assert(
            (await notesFrame(bobMac).locator("li").count()) === 3,
            "Only Alice's notes may be on the page",
          );
          await notesFrame(bobMac).getByText("Messages received: 1").waitFor({ timeout: 5_000 });

          // Stopped, it says so. It comes back by itself when Alice starts it again.
          await aliceMac.page.getByRole("button", { name: "Stop side panel" }).click();
          await bobMac.page
            .getByText("This side panel is not running")
            .waitFor({ timeout: 15_000 });
          await aliceMac.page.getByRole("button", { name: "Start", exact: true }).click();
          await notesFrame(bobMac).getByText("Note 1").waitFor({ timeout: 15_000 });

          const forkReply = bobMac.page
            .locator('button[aria-label="Fork from this response"]')
            .last();
          await forkReply.waitFor({ state: "attached", timeout: 25_000 });
          await forkReply.click();
          const fromReply = await waitForThreadPage(bobMac, sourceThreadId);
          assert(
            fromReply.envId === bobMac.environmentId,
            `Expected the fork on Bob's laptop, got ${fromReply.envId}`,
          );
          await waitUntil(
            "the fork shows Alice's prompt under her name",
            async () => {
              const body = await bobMac.page.locator("body").innerText();
              return body.includes(prompt) && body.includes("Alice Chen");
            },
            15_000,
          );
          await waitUntil(
            "the fork's worktree starts from Alice's pushed branch",
            async () => {
              const fork = readLaptopThread(bobMac, fromReply.threadId);
              const path = fork?.worktreePath;
              if (path && NodeFS.existsSync(NodePath.join(path, "RETRY.md"))) return true;
              const body = await bobMac.page.locator("body").innerText();
              throw new Error(`the fork is ${JSON.stringify(fork)}; the app shows ${body}`);
            },
            20_000,
          );

          assert(
            readLaptopThread(bobMac, fromReply.threadId)?.modelSelection.instanceId === "devReplay",
            "The fork must use Bob's default model",
          );

          // Alice's pages stay with her thread, so nothing Bob does in the fork can change them.
          assert(
            !readLaptopThread(bobMac, fromReply.threadId)?.sidePanels?.length,
            "The fork must start without Alice's panels",
          );
          assert(
            readLaptopThread(aliceMac, sourceThreadId)?.sidePanels?.[0]?.url === board,
            "Alice's thread must keep its page",
          );

          const followUp = `Now add a test for it ${runSuffix}`;
          await sendPrompt(bobMac, followUp, "first fixture turn complete");

          // 2. Forking from Alice's prompt hands it back to edit.
          await bobMac.page.goto(`${bobMac.url}${sharedPath}`, { waitUntil: "domcontentloaded" });
          const forkPrompt = bobMac.page
            .locator('button[aria-label="Fork from this message"]')
            .last();
          await forkPrompt.waitFor({ state: "attached", timeout: 25_000 });
          await forkPrompt.click();
          const fromPrompt = await waitForThreadPage(bobMac, sourceThreadId);
          assert(fromPrompt.envId === bobMac.environmentId, "Expected the fork on Bob's laptop");
          await waitUntil(
            "Alice's prompt waits in Bob's composer",
            async () =>
              (await bobMac.page.locator('[contenteditable="true"]').first().innerText()).includes(
                secondPrompt,
              ),
            15_000,
          );
          await waitUntil(
            "the fork carries the conversation before that prompt",
            async () => {
              const body = await bobMac.page.locator("body").innerText();
              return body.includes(prompt) && body.includes("Alice Chen");
            },
            15_000,
          );
        },
      ),
    });

    const workstreamReportsSuite =
      "10. A workstream shows what its threads report to those who may open them, and takes in a duplicate";
    suiteResults.push({
      name: workstreamReportsSuite,
      status: await runSuite(workstreamReportsSuite, async () => {
        await Promise.all([alice1.switchToOrg("acme"), bob.switchToOrg("acme")]);
        const mac = await harness.startLocalLaptop("alice-reports");
        await linkLaptop(harness, alice1, mac);
        await harness.runCli(mac, ["project", "add", mac.workspaceDir]);
        const threadTitle = `Stop double charges ${runSuffix}`;
        const { threadId } = JSON.parse(
          await harness.runCli(mac, [
            "thread",
            "start",
            mac.workspaceDir,
            "Why do checkout retries double charge?",
            "--title",
            threadTitle,
            "--wait",
            "--json",
          ]),
        ) as { threadId: string };

        const createWorkstream = async (title: string) => {
          const created = await alice1.apiJson<WorkstreamSummaryResponse>(
            "/api/dockyard/workstreams",
            { method: "POST", body: { title } },
          );
          assert(created.ok, `Could not create ${title} (${created.status})`);
          return created.data.workstream.id;
        };
        const keptId = await createWorkstream(`Checkout retries ${runSuffix}`);
        const copyTitle = `Retry checkout ${runSuffix}`;
        const copyId = await createWorkstream(copyTitle);
        const linked = await alice1.apiJson(`/api/dockyard/workstreams/${copyId}/threads`, {
          method: "POST",
          body: { threadId, environmentId: mac.environmentId, title: threadTitle },
        });
        assert(linked.ok, `Could not link the thread (${linked.status})`);

        // Alice's laptop reports the finished thread by itself, to a page that is already open.
        await openWorkstream(alice1, harness.cloudOrigin, copyId);
        const summary = alice1.page.locator('[data-workstream-summary="true"]');
        await summary.waitFor({ timeout: 15_000 });
        const reported = await waitUntil(
          "Alice's laptop reports the thread",
          async () => {
            const { data } = await alice1.apiJson<{
              threads: ReadonlyArray<{ report?: { status: string } | null }>;
            }>(`/api/dockyard/workstreams/${copyId}`);
            return data.threads[0]?.report?.status;
          },
          20_000,
        );
        assert(reported === "idle", `Expected a finished thread at rest, got ${reported}`);

        const catchUp = await alice1.apiJson<{
          workstreams?: ReadonlyArray<{ workstreamId: string; summary: string }>;
        }>(`/api/dockyard/catch-up?workstreamId=${copyId}`);
        assert(
          catchUp.data.workstreams?.[0]?.summary.includes(copyTitle),
          `Expected the workstream's summary, got ${JSON.stringify(catchUp.data).slice(0, 200)}`,
        );

        // Bob is not in the workstream, so its page only says that there is a thread.
        await openWorkstream(bob, harness.cloudOrigin, copyId);
        await bob.page.getByText("Private thread", { exact: true }).waitFor({ timeout: 15_000 });

        await openWorkstream(alice1, harness.cloudOrigin, keptId);
        await alice1.page
          .getByRole("button", { name: "More actions", exact: true })
          .click({ timeout: 15_000 });
        await alice1.page
          .getByRole("menuitem", { name: "Merge another workstream into this one" })
          .click();
        await alice1.page.getByRole("menuitem", { name: copyTitle }).click();
        await alice1.page.getByRole("button", { name: "Merge", exact: true }).click();
        await alice1.page
          .getByRole("link", { name: threadTitle })
          .first()
          .waitFor({ timeout: 15_000 });

        // Bob's open page moves along, and still names nothing of the thread.
        await bob.page.waitForURL(`**/workstreams/${keptId}`, { timeout: 15_000 });
        await bob.page.getByText("Private thread", { exact: true }).waitFor({ timeout: 15_000 });
        const seenByBob = await bob.apiJson(`/api/dockyard/workstreams/${keptId}`);
        assert(
          seenByBob.ok &&
            !JSON.stringify(seenByBob.data).includes(threadTitle) &&
            !(await bob.page.locator("body").innerText()).includes(threadTitle),
          "Bob must not learn the title of a thread they cannot open",
        );
        const gone = await alice1.apiJson(`/api/dockyard/workstreams/${copyId}`);
        assert(gone.status === 404, `The merged workstream must be gone, got ${gone.status}`);
      }),
    });

    const passedCount = suiteResults.filter((r) => r.status === "passed").length;
    const skippedCount = suiteResults.filter((r) => r.status === "skipped").length;
    console.log(
      `\n========================================================\nMultiplayer E2E complete: ${passedCount} passed, ${skippedCount} skipped\n========================================================`,
    );
  } finally {
    await harness.stop();
  }
}

await main();
