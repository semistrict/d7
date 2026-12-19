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
    --accent: #1e44c8;
    --accent-hover: #1736a3;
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
      --accent: #3b6ef5;
      --accent-hover: #2d5ce0;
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
    gap: 8px;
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
  .btn:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
  .btn:disabled { opacity: 0.55; cursor: default; }
  .btn-secondary {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text);
    margin-top: 10px;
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
  label.field-label {
    display: block;
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
    margin-bottom: 6px;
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
    outline: 2px solid var(--accent);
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
  .field-hint {
    margin: 6px 0 14px;
    font-size: 12px;
    color: var(--muted);
  }
  .check-row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 16px;
    font-size: 12.5px;
    color: var(--muted);
  }
`;

export function renderBouncerLoginPage(params: {
  readonly returnTo: string;
  readonly startHref: string;
  readonly issuerHost: string;
  readonly devLocalLoginEnabled: boolean;
  readonly error?: string | null;
}): Response {
  const returnToEsc = escapeHtml(params.returnTo);
  const startHrefEsc = escapeHtml(params.startHref);
  const issuerHostEsc = escapeHtml(params.issuerHost);
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dockyard 7: Sign in with Bouncer</title>
  <link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />
  ${FONT_LINKS}
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div id="login-card" class="card" data-return-to="${returnToEsc}">
    <div class="brand">DOCKYARD <span class="badge">7</span></div>
    <h1>Sign in to Dockyard 7</h1>
    <p>Passwordless sign-in via <strong>${issuerHostEsc}</strong> with anonymous pairwise IDs, organizations, and role-based access control.</p>
    ${params.error ? `<div class="error">${escapeHtml(params.error)}</div>` : ""}
    <a id="start-btn" class="btn" href="${startHrefEsc}">Continue with Bouncer</a>
    <p class="note">Your email address is never shared with Dockyard 7. You can connect GitHub repositories after signing in.</p>
    ${
      params.devLocalLoginEnabled
        ? `<div class="dev-box">
      <div class="dev-label">Local Dev Quick Login</div>
      <div class="dev-row">
        <form method="POST" action="/api/auth/dev-login">
          <input type="hidden" name="login" value="alice" />
          <input type="hidden" name="name" value="Alice Dev" />
          <input type="hidden" name="returnTo" value="${returnToEsc}" />
          <button class="btn btn-secondary" type="submit">Sign in as @alice</button>
        </form>
        <form method="POST" action="/api/auth/dev-login">
          <input type="hidden" name="login" value="bob" />
          <input type="hidden" name="name" value="Bob Teammate" />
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
            <option value="developer">developer</option>
            <option value="member">member</option>
            <option value="viewer">viewer</option>
          </select>
        </div>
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

export function renderOrgOnboardingPage(params: {
  readonly userLabel: string;
  readonly suggestedSlug: string;
  readonly baseDomain: string;
  /** `returnTo` / `org` query string carried by the form and the recheck link. */
  readonly query: string;
  readonly error?: string | null;
  readonly status?: number;
}): Response {
  const queryEsc = escapeHtml(params.query);
  const userLabelEsc = escapeHtml(params.userLabel);
  const suggestedSlugEsc = escapeHtml(params.suggestedSlug);
  const baseDomainEsc = escapeHtml(params.baseDomain);
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dockyard 7: Create Organization</title>
  <link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />
  ${FONT_LINKS}
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="card">
    <div class="brand">DOCKYARD <span class="badge">7</span></div>
    <h1>Create your organization</h1>
    <p>Signed in via Bouncer as <strong>${userLabelEsc}</strong>. Pick a lowercase organization name for your Dockyard 7 workspace.</p>
    ${params.error ? `<div class="error">${escapeHtml(params.error)}</div>` : ""}
    <form method="POST" action="/api/auth/onboarding?${queryEsc}">
      <label class="field-label" for="org-slug">Organization name</label>
      <input
        id="org-slug"
        type="text"
        name="slug"
        value="${suggestedSlugEsc}"
        placeholder="e.g. semistrict"
        pattern="[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?"
        autocomplete="off"
        required
        autofocus
      />
      <div class="field-hint">Your workspace will be hosted at <code>&lt;name&gt;.${baseDomainEsc}</code> (lowercase letters, numbers, and single hyphens).</div>
      <label class="field-label" for="org-domains">Auto-join email domains (optional)</label>
      <input
        id="org-domains"
        type="text"
        name="domains"
        placeholder="e.g. acme.com"
        autocomplete="off"
      />
      <div class="field-hint">Optional comma-separated email domains for teammates.</div>
      <label class="check-row">
        <input type="checkbox" name="autoJoinDomains" value="1" />
        <span>Automatically add teammates signing in with these email domains</span>
      </label>
      <button class="btn" type="submit">Create &amp; continue</button>
    </form>
    <a class="btn btn-secondary" href="/api/auth/onboarding?recheck=1&amp;${queryEsc}">Already accepted an invite? Continue</a>
    <a class="btn btn-secondary" href="/api/auth/logout">Sign out</a>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: params.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
