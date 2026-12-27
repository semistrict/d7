import { randomToken } from "./crypto.ts";
import type { ForgeKind } from "./forge/types.ts";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const FONT_LINKS = [
  `<link rel="preconnect" href="https://fonts.googleapis.com" />`,
  `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />`,
  `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@100..125,400..800&family=Martian+Mono:wght@400;500;600&display=swap" />`,
].join("\n  ");

const SHARED_STYLES = `
  :root {
    --bg: #f3f0e6;
    --card: #fbf9f2;
    --surface: #eae6d9;
    --border: #c4bfb0;
    --border-strong: #8e8b7d;
    --text: #14213d;
    --muted: #5b657a;
    --accent: #14213d;
    --accent-hover: #0d1629;
    --danger: #d4421e;
    --danger-bg: rgba(212, 66, 30, 0.08);
    --badge-bg: #14213d;
    --badge-fg: #fbf9f2;
    --font-sans: "Archivo", ui-sans-serif, system-ui, -apple-system, sans-serif;
    --font-mono: "Martian Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0c1220;
      --card: #121b2e;
      --surface: #080d18;
      --border: #22304d;
      --border-strong: #344a75;
      --text: #eaecef;
      --muted: #7f8fa8;
      --accent: #eaecef;
      --accent-hover: #ffffff;
      --danger: #e5534b;
      --danger-bg: rgba(229, 83, 75, 0.14);
      --badge-bg: #3b6ef5;
      --badge-fg: #ffffff;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font-sans);
    padding: 24px;
  }
  .card {
    width: 100%;
    max-width: 440px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 32px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 800;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    font-size: 14px;
    margin-bottom: 18px;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 24px;
    height: 22px;
    padding: 0 6px;
    border-radius: 2px;
    background: var(--badge-bg);
    color: var(--badge-fg);
    font-family: var(--font-mono);
    font-size: 12px;
    font-weight: 700;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 21px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  p {
    margin: 0 0 20px;
    color: var(--muted);
    font-size: 14px;
    line-height: 1.55;
  }
  .btn {
    width: 100%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 9px;
    padding: 11px 16px;
    border-radius: 3px;
    border: 1px solid var(--accent);
    background: var(--accent);
    color: #ffffff;
    font-family: var(--font-sans);
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
  }
  @media (prefers-color-scheme: dark) {
    .btn {
      color: #0c1220;
    }
  }
  .btn:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
  .btn:disabled { opacity: 0.55; cursor: default; }
  .btn svg {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
  }
  .btn-secondary {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text);
    margin-top: 10px;
  }
  @media (prefers-color-scheme: dark) {
    .btn-secondary {
      color: var(--text);
    }
  }
  .btn-secondary:hover:not(:disabled) {
    background: var(--surface);
    border-color: var(--border-strong);
  }
  .error {
    margin-bottom: 16px;
    padding: 10px 12px;
    border-radius: 3px;
    border: 1px solid var(--danger);
    background: var(--danger-bg);
    color: var(--danger);
    font-size: 13px;
  }
  .note {
    margin-top: 14px;
    margin-bottom: 0;
    font-size: 12px;
    color: var(--muted);
  }
  .dev-box {
    margin-top: 22px;
    padding-top: 18px;
    border-top: 1px dashed var(--border);
  }
  .dev-label {
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--muted);
    margin-bottom: 10px;
  }
  .dev-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .dev-row .btn-secondary {
    margin-top: 0;
  }
  input[type="text"],
  select {
    width: 100%;
    padding: 10px 12px;
    border-radius: 3px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 14px;
  }
  input[type="text"]:focus,
  select:focus {
    outline: 2px solid var(--badge-bg);
    outline-offset: -1px;
  }
  .dev-team-form {
    margin-top: 12px;
    display: grid;
    gap: 8px;
  }
  .dev-team-form input[type="text"],
  .dev-team-form select {
    padding: 8px 10px;
    font-size: 12.5px;
  }
`;

const GITHUB_ICON_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.57.11.78-.25.78-.55 0-.27-.01-1.16-.02-2.1-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.47.11-3.05 0 0 .97-.31 3.18 1.18a11.06 11.06 0 0 1 5.79 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.58.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.13 0 1.54-.01 2.78-.01 3.16 0 .31.21.67.79.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z"/></svg>`;

const GENERIC_FORGE_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M6 9v6"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>`;

export function renderForgeLoginPage(params: {
  readonly providerName: string;
  readonly providerKind?: ForgeKind;
  readonly providerHost?: string;
  readonly startHref: string;
  readonly returnTo: string;
  readonly devLocalLoginEnabled: boolean;
  readonly error?: string | null;
}): Response {
  const providerKind: ForgeKind = params.providerKind ?? "github";
  const providerNameEsc = escapeHtml(params.providerName);
  const returnToEsc = escapeHtml(params.returnTo);
  const startHrefEsc = escapeHtml(params.startHref);
  const hostNote = params.providerHost ? ` (${escapeHtml(params.providerHost)})` : "";
  const iconSvg = providerKind === "github" ? GITHUB_ICON_SVG : GENERIC_FORGE_ICON_SVG;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dockyard 7: Sign in with ${providerNameEsc}</title>
  <link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />
  ${FONT_LINKS}
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div id="login-card" class="card" data-return-to="${returnToEsc}">
    <div class="brand">DOCKYARD <span class="badge">7</span></div>
    <h1>Sign in to Dockyard 7</h1>
    <p>Authenticate with <strong>${providerNameEsc}</strong>${hostNote} to access your organizations, teams, and repositories.</p>
    ${params.error ? `<div class="error">${escapeHtml(params.error)}</div>` : ""}
    <a id="start-btn" class="btn" href="${startHrefEsc}">${iconSvg}<span>Sign in with ${providerNameEsc}</span></a>
    <p class="note">Organizations and team memberships are synced directly from ${providerNameEsc}.</p>
    ${
      params.devLocalLoginEnabled
        ? `<div class="dev-box">
      <div class="dev-label">Local Dev Quick Login</div>
      <div class="dev-row">
        <form method="POST" action="/api/auth/dev-login">
          <input type="hidden" name="login" value="alice" />
          <input type="hidden" name="name" value="Alice Dev" />
          <input type="hidden" name="teams" value="core,platform" />
          <input type="hidden" name="returnTo" value="${returnToEsc}" />
          <button class="btn btn-secondary" type="submit">Sign in as @alice</button>
        </form>
        <form method="POST" action="/api/auth/dev-login">
          <input type="hidden" name="login" value="bob" />
          <input type="hidden" name="name" value="Bob Teammate" />
          <input type="hidden" name="teams" value="core,platform" />
          <input type="hidden" name="returnTo" value="${returnToEsc}" />
          <button class="btn btn-secondary" type="submit">Sign in as @bob</button>
        </form>
      </div>
      <form class="dev-team-form" method="POST" action="/api/auth/dev-login">
        <input type="hidden" name="returnTo" value="${returnToEsc}" />
        <div class="dev-row">
          <input type="text" name="login" placeholder="user (e.g. alice)" value="alice" required />
          <input type="text" name="name" placeholder="display name" />
        </div>
        <div class="dev-row">
          <input type="text" name="org" placeholder="org slug (e.g. acme)" />
          <select name="role" aria-label="Role">
            <option value="admin">admin</option>
            <option value="member">member</option>
            <option value="viewer">viewer</option>
          </select>
        </div>
        <input type="text" name="teams" placeholder="teams CSV (e.g. core,platform)" value="core,platform" />
        <button class="btn btn-secondary" type="submit">Sign in to Dev Org</button>
      </form>
    </div>`
        : ""
    }
  </div>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function renderWaitlistPage(params: {
  readonly providerName: string;
  readonly login: string;
  readonly displayName: string;
  readonly email: string | null;
}): Response {
  const providerNameEsc = escapeHtml(params.providerName);
  const loginEsc = escapeHtml(params.login);
  const displayNameEsc = escapeHtml(params.displayName);
  const emailEsc = params.email ? escapeHtml(params.email) : null;
  const showDisplayName =
    params.displayName.trim() &&
    params.displayName.trim().toLowerCase() !== params.login.trim().toLowerCase();

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dockyard 7: You're on the waitlist</title>
  <link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />
  ${FONT_LINKS}
  <style>${SHARED_STYLES}
  .account-box {
    margin-bottom: 20px;
    padding: 12px 14px;
    border-radius: 3px;
    border: 1px solid var(--border);
    background: var(--surface);
    font-family: var(--font-mono);
    font-size: 12.5px;
    line-height: 1.5;
  }
  .account-handle {
    font-weight: 600;
    color: var(--text);
  }
  .account-meta {
    color: var(--muted);
    margin-top: 2px;
    word-break: break-word;
  }
  </style>
</head>
<body>
  <div id="waitlist-card" class="card">
    <div class="brand">DOCKYARD <span class="badge">7</span></div>
    <h1>You're on the waitlist</h1>
    <p>Dockyard 7 is currently invite-only. Your ${providerNameEsc} account has been added to the waitlist and you'll be able to sign in once your access is approved.</p>
    <div class="account-box">
      <div class="account-handle">@${loginEsc}${showDisplayName ? ` · ${displayNameEsc}` : ""}</div>
      ${emailEsc ? `<div class="account-meta">${emailEsc}</div>` : ""}
    </div>
    <a class="btn btn-secondary" href="/api/auth/login?start=1">Sign in with a different account</a>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: 403,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function renderLocalBrowserConnectPage(params: {
  readonly label: string;
  readonly login: string;
  readonly displayName: string;
  readonly token: string;
  readonly error?: string | null;
}): Response {
  const labelEsc = escapeHtml(params.label);
  const loginEsc = escapeHtml(params.login);
  const displayNameEsc = escapeHtml(params.displayName);
  const tokenEsc = escapeHtml(params.token);
  const errorEsc = params.error ? escapeHtml(params.error) : null;
  const showDisplayName =
    params.displayName.trim().length > 0 &&
    params.displayName.trim().toLowerCase() !== params.login.trim().toLowerCase();

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dockyard 7: Sign in ${labelEsc}</title>
  <link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />
  ${FONT_LINKS}
  <style>${SHARED_STYLES}
  .meta-box {
    margin-bottom: 20px;
    padding: 12px 14px;
    border-radius: 3px;
    border: 1px solid var(--border);
    background: var(--surface);
    font-family: var(--font-mono);
    font-size: 12.5px;
    line-height: 1.5;
  }
  .meta-primary {
    font-weight: 600;
    color: var(--text);
  }
  .meta-secondary {
    color: var(--muted);
    margin-top: 2px;
  }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">DOCKYARD <span class="badge">7</span></div>
    <h1>Sign in to Dockyard 7</h1>
    <p>Connect this computer to your Dockyard 7 account to sync threads, workstreams, and projects.</p>
    ${errorEsc ? `<div class="error" role="alert">${errorEsc}</div>` : ""}
    <div class="meta-box">
      <div class="meta-primary">${labelEsc}</div>
      <div class="meta-secondary">@${loginEsc}${showDisplayName ? ` · ${displayNameEsc}` : ""}</div>
    </div>
    <form method="POST" action="/api/auth/local-browser">
      <input type="hidden" name="token" value="${tokenEsc}" />
      <button type="submit" class="btn btn-primary">Continue as @${loginEsc}</button>
    </form>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: errorEsc ? 409 : 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function renderLocalBrowserErrorPage(params: {
  readonly title: string;
  readonly message: string;
  readonly status: number;
  readonly returnHref?: string;
}): Response {
  const titleEsc = escapeHtml(params.title);
  const messageEsc = escapeHtml(params.message);
  const returnHrefEsc = params.returnHref ? escapeHtml(params.returnHref) : "/api/auth/login";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dockyard 7: ${titleEsc}</title>
  <link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />
  ${FONT_LINKS}
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="card">
    <div class="brand">DOCKYARD <span class="badge">7</span></div>
    <h1>${titleEsc}</h1>
    <p>${messageEsc}</p>
    <a class="btn btn-secondary" href="${returnHrefEsc}">Switch account</a>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: params.status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function renderLinkApproval(input: {
  source: string;
  organization: string;
  login: string;
  status: string;
  personal: boolean;
  choices: ReadonlyArray<{ name: string; personal: boolean; href: string }>;
  action: string;
}) {
  const active = input.status === "active";
  const pending = input.status === "pending";
  const title = active
    ? "Hotbed is connected"
    : pending
      ? "Connect Hotbed?"
      : input.status === "expired"
        ? "Request expired"
        : "Hotbed disconnected";
  const label = (name: string, personal: boolean) =>
    escapeHtml(name) + (personal ? " (personal)" : "");
  const current = label(input.organization, input.personal);
  const nonce = pending && input.choices.length ? randomToken() : null;
  const workspace = nonce
    ? `<div class="workspace">
      <label for="workspace">Dockyard 7 workspace</label>
      <select id="workspace" autocomplete="off" disabled>
        <option value="" selected>${current}</option>
        ${input.choices
          .map(
            ({ name, personal, href }) =>
              `<option value="${escapeHtml(href)}">${label(name, personal)}</option>`,
          )
          .join("")}
      </select>
      <noscript>${input.choices
        .map(
          ({ name, personal, href }) =>
            `<a class="btn btn-secondary" href="${escapeHtml(href)}">${label(name, personal)}</a>`,
        )
        .join("")}</noscript>
      <script nonce="${nonce}">
        const workspace = document.getElementById("workspace");
        workspace.disabled = false;
        workspace.addEventListener("change", () => {
          if (!workspace.value) return;
          workspace.disabled = true;
          const confirm = document.querySelector('button[type="submit"]');
          if (confirm) confirm.disabled = true;
          location.replace(workspace.value);
        });
      </script>
    </div>`
    : `<p>Dockyard 7 workspace <strong>${current}</strong></p>`;
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title} · Dockyard 7</title>
    <style>${SHARED_STYLES}
      strong { color: var(--text); overflow-wrap: anywhere; }
      .note { overflow-wrap: anywhere; }
      .workspace { margin-bottom: 20px; }
      .workspace label { display: block; font-size: 14px; font-weight: 600; margin-bottom: 7px; }
      .workspace select {
        color-scheme: light dark;
        font: 600 16px var(--font-sans);
        border-color: var(--border-strong);
        cursor: pointer;
      }
      @media (max-width: 480px) {
        body { padding: 12px; }
        .card { padding: 20px; }
      }
    </style>
    </head><body><main class="card">
    <div class="brand">Dockyard <span class="badge">7</span></div>
    <h1>${title}</h1>
    <p>Hotbed organization <strong>${escapeHtml(input.source)}</strong></p>
    ${workspace}
    ${
      pending || active
        ? `<p>Hotbed can look up links and send reviews to ${input.personal ? "all your synced threads" : "your shared and workstream threads in this workspace"}. Reviews can start agents with the thread’s permissions, including after your computer reconnects.</p>
    ${pending ? "<p>Only connect if you started this request in Hotbed and trust its organization.</p>" : "<p>You can return to Hotbed. Disconnecting cancels waiting reviews. It cannot recall a review already sent to your machine.</p>"}
    ${
      input.action
        ? `<form method="post" action="${escapeHtml(input.action)}">
    <button class="btn" type="submit">${active ? "Disconnect Hotbed" : "Connect Hotbed"}</button></form>`
        : '<p class="error">Only a workspace administrator can manage this connection.</p>'
    }
    ${pending ? `<a class="btn btn-secondary" href="/">Cancel</a>` : ""}`
        : "<p>Return to Hotbed to start a new request.</p>"
    }
    <p class="note">Signed in as ${escapeHtml(input.login)}</p>
    </main></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
        "Content-Security-Policy":
          `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'` +
          (nonce ? `; script-src 'nonce-${nonce}'` : ""),
      },
    },
  );
}
