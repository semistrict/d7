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
  input[type="text"], input[type="password"] {
    width: 100%;
    padding: 10px 12px;
    border-radius: 3px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 14px;
    letter-spacing: 0.06em;
  }
  input[type="text"]:focus, input[type="password"]:focus {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }
  .code-box {
    margin: 16px 0;
    padding: 16px;
    border-radius: 3px;
    border: 1px solid var(--border);
    background: var(--surface);
    text-align: center;
  }
  .code-row {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 12px;
  }
  .user-code {
    font-family: var(--font-mono);
    font-size: 26px;
    font-weight: 700;
    letter-spacing: 0.16em;
    color: var(--accent);
    user-select: all;
  }
  .copy-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-radius: 3px;
    border: 1px solid var(--border);
    background: var(--card);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    cursor: pointer;
    flex-shrink: 0;
  }
  .copy-btn:hover {
    border-color: var(--border-strong);
    background: var(--bg);
  }
  .copy-btn.copied {
    border-color: var(--accent);
    color: var(--accent);
  }
  .status {
    margin-top: 12px;
    font-size: 13px;
    color: var(--muted);
    text-align: center;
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
`;

export function renderGitHubLoginPage(params: {
  readonly returnTo: string;
  readonly devLocalLoginEnabled: boolean;
  readonly error?: string | null;
}): Response {
  const returnToEsc = escapeHtml(params.returnTo);
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dockyard 7: Sign in with GitHub</title>
  <link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />
  ${FONT_LINKS}
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div id="login-card" class="card" data-return-to="${returnToEsc}">
    <div class="brand">DOCKYARD <span class="badge">7</span></div>
    <h1>Sign in with GitHub</h1>
    <p>Authenticate with GitHub to access your cloud coding workspaces, organization repositories, and shared threads.</p>
    ${params.error ? `<div class="error">${escapeHtml(params.error)}</div>` : ""}
    <div id="start-view">
      <button id="start-btn" class="btn" type="button">Continue with GitHub</button>
    </div>
    <div id="device-view" style="display:none">
      <div class="code-box">
        <div style="font-size:12px;color:var(--muted);margin-bottom:8px">Enter this code on GitHub</div>
        <div class="code-row">
          <div id="user-code" class="user-code">----</div>
          <button id="copy-btn" class="copy-btn" type="button" aria-label="Copy device code">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="1"></rect><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"></path></svg>
            <span id="copy-label">Copy</span>
          </button>
        </div>
      </div>
      <a id="verify-link" class="btn" href="https://github.com/login/device" target="_blank" rel="noopener noreferrer">Open GitHub Verification</a>
      <div id="poll-status" class="status">Waiting for GitHub authorization...</div>
    </div>
    <div id="err-box" class="error" style="display:none"></div>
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
    </div>`
        : ""
    }
  </div>
  <script>
    const returnTo = document.getElementById("login-card")?.getAttribute("data-return-to") || "/";
    const startBtn = document.getElementById("start-btn");
    const startView = document.getElementById("start-view");
    const deviceView = document.getElementById("device-view");
    const userCodeEl = document.getElementById("user-code");
    const copyBtn = document.getElementById("copy-btn");
    const copyLabel = document.getElementById("copy-label");
    const verifyLink = document.getElementById("verify-link");
    const pollStatus = document.getElementById("poll-status");
    const errBox = document.getElementById("err-box");
    let copyTimer = null;

    async function copyCode() {
      const code = (userCodeEl.textContent || "").trim();
      if (!code || code === "----") return;
      try {
        await navigator.clipboard.writeText(code);
      } catch {
        const ta = document.createElement("textarea");
        ta.value = code;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      copyBtn.classList.add("copied");
      copyLabel.textContent = "Copied";
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyBtn.classList.remove("copied");
        copyLabel.textContent = "Copy";
      }, 2000);
    }

    copyBtn.addEventListener("click", () => {
      void copyCode();
    });

    function showError(msg) {
      errBox.textContent = msg;
      errBox.style.display = "block";
    }

    startBtn.addEventListener("click", async () => {
      startBtn.disabled = true;
      startBtn.textContent = "Starting GitHub login...";
      errBox.style.display = "none";
      try {
        const res = await fetch("/api/auth/github/device/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ returnTo }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Failed to start GitHub login");
        userCodeEl.textContent = data.userCode;
        verifyLink.href = data.verificationUri;
        startView.style.display = "none";
        deviceView.style.display = "block";

        let intervalMs = (data.interval || 5) * 1000;
        const poll = async () => {
          const pr = await fetch("/api/auth/github/device/poll", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ stateId: data.stateId }),
          });
          const pdata = await pr.json();
          if (pdata.status === "authenticated" || pdata.status === "signup_required") {
            window.location.href = pdata.redirectTo || "/";
            return;
          }
          if (pdata.status === "pending") {
            if (pdata.slowDown) intervalMs += 5000;
            setTimeout(poll, intervalMs);
            return;
          }
          showError(pdata.error || "GitHub authorization failed.");
          pollStatus.textContent = "Reload to try again.";
        };
        setTimeout(poll, intervalMs);
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err));
        startBtn.disabled = false;
        startBtn.textContent = "Continue with GitHub";
      }
    });
  </script>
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

export function renderSignupCodePage(params: {
  readonly githubLogin: string;
  readonly error?: string | null;
  readonly status?: number;
}): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dockyard 7: Enter Invite Code</title>
  <link rel="icon" type="image/svg+xml" href="/_dockyard/favicon.svg" />
  ${FONT_LINKS}
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div class="card">
    <div class="brand">DOCKYARD <span class="badge">7</span></div>
    <h1>Enter Invite Code</h1>
    <p>Signed in as <strong>@${escapeHtml(params.githubLogin)}</strong>. New accounts require a signup or organization invite code.</p>
    ${params.error ? `<div class="error">${escapeHtml(params.error)}</div>` : ""}
    <form method="POST" action="/api/auth/signup-code">
      <input type="text" name="code" placeholder="ENTER CODE" autocomplete="off" required autofocus />
      <button class="btn" style="margin-top:14px" type="submit">Continue to Dockyard 7</button>
    </form>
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
