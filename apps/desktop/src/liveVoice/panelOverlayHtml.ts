export const DESKTOP_PANEL_COMPACT_WIDTH = 368;
export const DESKTOP_PANEL_COMPACT_HEIGHT = 432;
export const DESKTOP_PANEL_EXPANDED_WIDTH = 420;
export const DESKTOP_PANEL_EXPANDED_HEIGHT = 540;

export function createDesktopPanelOverlayHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    color: #f4f4f5;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
    font-size: 13px;
    -webkit-font-smoothing: antialiased;
  }
  #shell {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: 16px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(16, 17, 22, 0.93);
    backdrop-filter: blur(24px);
    -webkit-backdrop-filter: blur(24px);
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    -webkit-app-region: drag;
    user-select: none;
  }
  .title-group {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: #22c55e;
    flex: none;
  }
  .title {
    font-size: 12px;
    font-weight: 600;
    color: #fafafa;
    white-space: nowrap;
  }
  .timer {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    color: #a1a1aa;
    font-variant-numeric: tabular-nums;
  }
  .model-badge {
    max-width: 136px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    font-size: 10px;
    color: #d4d4d8;
  }
  .header-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    -webkit-app-region: no-drag;
  }
  button {
    font: inherit;
    color: inherit;
    border: 0;
    background: transparent;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    transition: background 120ms ease, color 120ms ease, opacity 120ms ease;
  }
  button:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .icon-btn {
    width: 26px;
    height: 26px;
    border-radius: 7px;
    color: #a1a1aa;
  }
  .icon-btn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.09);
    color: #fafafa;
  }
  .icon-btn.active {
    background: rgba(34, 197, 94, 0.18);
    color: #86efac;
  }
  #status-bar {
    display: none;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    background: rgba(99, 102, 241, 0.08);
    color: #c7d2fe;
    font-size: 11px;
  }
  #status-bar.visible { display: flex; }
  #transcript {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  #transcript::-webkit-scrollbar { width: 6px; }
  #transcript::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.14);
    border-radius: 999px;
  }
  .empty {
    margin: auto;
    text-align: center;
    color: #71717a;
    font-size: 12px;
    padding: 16px;
  }
  .bubble {
    max-width: 88%;
    padding: 8px 11px;
    border-radius: 12px;
    line-height: 1.45;
    font-size: 12.5px;
    word-break: break-word;
    white-space: pre-wrap;
  }
  .bubble.user {
    align-self: flex-end;
    background: rgba(99, 102, 241, 0.24);
    border: 1px solid rgba(129, 140, 248, 0.28);
    color: #eef2ff;
  }
  .bubble.assistant {
    align-self: flex-start;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #f4f4f5;
  }
  .tool-card {
    align-self: stretch;
    padding: 7px 10px;
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.09);
    background: rgba(255, 255, 255, 0.035);
    font-size: 11px;
  }
  .tool-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .tool-name {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-weight: 600;
    color: #e4e4e7;
  }
  .tool-status {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 999px;
    text-transform: lowercase;
  }
  .tool-status.done { color: #86efac; background: rgba(34, 197, 94, 0.14); }
  .tool-status.running { color: #93c5fd; background: rgba(59, 130, 246, 0.16); }
  .tool-status.error { color: #fca5a5; background: rgba(239, 68, 68, 0.16); }
  .tool-summary {
    margin-top: 3px;
    color: #a1a1aa;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  #note-form {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 10px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }
  #note-input {
    flex: 1;
    min-width: 0;
    height: 30px;
    padding: 0 10px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.11);
    background: rgba(255, 255, 255, 0.05);
    color: #fafafa;
    font: inherit;
    font-size: 12px;
    outline: none;
  }
  #note-input:focus {
    border-color: rgba(129, 140, 248, 0.65);
  }
  #note-input::placeholder { color: #71717a; }
  footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(255, 255, 255, 0.025);
    user-select: none;
  }
  .footer-left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .pill-btn {
    height: 28px;
    padding: 0 10px;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 500;
    background: rgba(255, 255, 255, 0.08);
    color: #f4f4f5;
  }
  .pill-btn:hover { background: rgba(255, 255, 255, 0.14); }
  .pill-btn.danger {
    background: rgba(239, 68, 68, 0.85);
    color: #fff;
  }
  .pill-btn.danger:hover { background: rgba(239, 68, 68, 1); }
  .meter {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    height: 12px;
    margin-left: 2px;
  }
  .meter-bar {
    width: 2px;
    height: 12px;
    border-radius: 999px;
    background: #60a5fa;
    transform-origin: center;
    transform: scaleY(0.24);
    transition: transform 70ms linear, background 120ms ease;
  }
  .meter.speaking .meter-bar { background: #34d399; }
  .meter.muted .meter-bar { background: #71717a; }
  #hearing {
    display: none;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    font-weight: 500;
    color: #4ade80;
    white-space: nowrap;
  }
  #hearing.visible { display: inline-flex; }
</style>
</head>
<body>
<div id="shell">
  <header>
    <div class="title-group">
      <span class="dot"></span>
      <span class="title">Orb</span>
      <span class="timer" id="timer">00:00</span>
      <span class="model-badge" id="model" style="display:none"></span>
    </div>
    <div class="header-actions">
      <button type="button" class="icon-btn" id="expand-btn" title="Toggle size" aria-label="Toggle size">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
      </button>
      <button type="button" class="icon-btn" id="close-btn" title="Collapse" aria-label="Collapse">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>
  </header>

  <div id="status-bar"><span id="status-text"></span></div>

  <div id="transcript">
    <div class="empty">Listening… speak naturally or type a note below.</div>
  </div>

  <form id="note-form">
    <input id="note-input" type="text" placeholder="Type a note…" autocomplete="off" />
    <button type="submit" class="icon-btn" id="send-btn" aria-label="Send" disabled>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 10 4 15 9 20"/><path d="M20 4v7a4 4 0 0 1-4 4H4"/></svg>
    </button>
  </form>

  <footer>
    <div class="footer-left">
      <button type="button" class="pill-btn" id="mic-btn">
        <span id="mic-label">Mic</span>
        <span class="meter" id="meter">
          <span class="meter-bar"></span>
          <span class="meter-bar"></span>
          <span class="meter-bar"></span>
          <span class="meter-bar"></span>
          <span class="meter-bar"></span>
        </span>
      </button>
      <span id="hearing"><span class="dot" style="width:6px;height:6px"></span><span id="hearing-label">Hearing you</span></span>
      <button type="button" class="icon-btn" id="speaker-btn" title="Toggle assistant audio" aria-label="Toggle assistant audio">
        <svg id="speaker-on-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
        <svg id="speaker-off-icon" style="display:none" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>
      </button>
      <button type="button" class="icon-btn" id="screen-btn" style="display:none" title="Share screen with Orb" aria-label="Share screen with Orb">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/><path d="m9 10 3-3 3 3"/><path d="M12 7v6"/></svg>
      </button>
      <button type="button" class="icon-btn" id="camera-btn" style="display:none" title="Share camera with Orb" aria-label="Share camera with Orb">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>
      </button>
    </div>
    <button type="button" class="pill-btn danger" id="stop-btn">Stop</button>
  </footer>
</div>
<script>
(() => {
  const bridge = window.desktopBridge && window.desktopBridge.liveVoiceOrb;
  const timerEl = document.getElementById("timer");
  const modelEl = document.getElementById("model");
  const statusBar = document.getElementById("status-bar");
  const statusText = document.getElementById("status-text");
  const transcriptEl = document.getElementById("transcript");
  const noteForm = document.getElementById("note-form");
  const noteInput = document.getElementById("note-input");
  const sendBtn = document.getElementById("send-btn");
  const micBtn = document.getElementById("mic-btn");
  const micLabel = document.getElementById("mic-label");
  const meterEl = document.getElementById("meter");
  const meterBars = Array.from(meterEl.querySelectorAll(".meter-bar"));
  const hearingEl = document.getElementById("hearing");
  const hearingLabel = document.getElementById("hearing-label");
  const speakerBtn = document.getElementById("speaker-btn");
  const speakerOnIcon = document.getElementById("speaker-on-icon");
  const speakerOffIcon = document.getElementById("speaker-off-icon");
  const screenBtn = document.getElementById("screen-btn");
  const cameraBtn = document.getElementById("camera-btn");
  const expandBtn = document.getElementById("expand-btn");
  const closeBtn = document.getElementById("close-btn");
  const stopBtn = document.getElementById("stop-btn");

  let latestState = null;
  let lastTranscriptKey = "";

  function formatDuration(startedAt) {
    if (!startedAt) return "00:00";
    const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const mins = Math.floor(elapsed / 60);
    const secs = elapsed % 60;
    return String(mins).padStart(2, "0") + ":" + String(secs).padStart(2, "0");
  }

  function updateSendEnabled() {
    sendBtn.disabled = !noteInput.value.trim();
  }

  function renderTranscript(items) {
    const key = JSON.stringify(items || []);
    if (key === lastTranscriptKey) return;
    lastTranscriptKey = key;

    const wasNearBottom =
      transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight < 48;

    transcriptEl.textContent = "";
    if (!items || items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "Listening… speak naturally or type a note below.";
      transcriptEl.appendChild(empty);
      return;
    }

    for (const item of items) {
      if (item.kind === "tool") {
        const card = document.createElement("div");
        card.className = "tool-card";
        const head = document.createElement("div");
        head.className = "tool-head";
        const name = document.createElement("span");
        name.className = "tool-name";
        name.textContent = item.name;
        const badge = document.createElement("span");
        badge.className = "tool-status " + item.status;
        badge.textContent = item.status;
        head.appendChild(name);
        head.appendChild(badge);
        card.appendChild(head);
        if (item.summary && item.summary !== item.name) {
          const summary = document.createElement("div");
          summary.className = "tool-summary";
          summary.textContent = item.summary;
          card.appendChild(summary);
        }
        transcriptEl.appendChild(card);
      } else {
        const bubble = document.createElement("div");
        bubble.className = "bubble " + item.kind;
        bubble.textContent = item.text || "";
        transcriptEl.appendChild(bubble);
      }
    }

    if (wasNearBottom) {
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
    }
  }

  function applyState(state) {
    latestState = state;
    timerEl.textContent = formatDuration(state.startedAt || null);

    if (state.model) {
      modelEl.textContent = state.model;
      modelEl.style.display = "inline-block";
    } else {
      modelEl.style.display = "none";
    }

    if (state.statusHint) {
      statusText.textContent = state.statusHint;
      statusBar.classList.add("visible");
    } else {
      statusBar.classList.remove("visible");
    }

    micLabel.textContent = state.muted ? "Muted" : "Mic";
    micBtn.className = state.muted ? "pill-btn danger" : "pill-btn";
    meterEl.className =
      "meter" + (state.muted ? " muted" : state.userSpeaking ? " speaking" : "");

    const level = state.muted ? 0 : Math.min(1, state.inputLevel || 0);
    const weights = [0.6, 0.9, 1.0, 0.85, 0.55];
    for (let i = 0; i < meterBars.length; i++) {
      const scale = state.muted ? 0.2 : Math.min(1, 0.22 + level * weights[i] * 0.9);
      meterBars[i].style.transform = "scaleY(" + scale.toFixed(2) + ")";
    }

    if (state.userSpeaking && !state.muted) {
      hearingLabel.textContent = state.userSpeechConfirmed ? "Heard" : "Hearing you";
      hearingEl.classList.add("visible");
    } else {
      hearingEl.classList.remove("visible");
    }

    const spkMuted = Boolean(state.speakerMuted);
    speakerOnIcon.style.display = spkMuted ? "none" : "block";
    speakerOffIcon.style.display = spkMuted ? "block" : "none";

    const showVideoControls = Boolean(state.supportsVideo) && state.phase === "active";
    screenBtn.style.display = showVideoControls ? "inline-flex" : "none";
    cameraBtn.style.display = showVideoControls ? "inline-flex" : "none";
    screenBtn.classList.toggle("active", state.videoMode === "screen");
    cameraBtn.classList.toggle("active", state.videoMode === "camera");

    if (state.transcript !== undefined) {
      renderTranscript(state.transcript);
    }
    updateSendEnabled();
  }

  setInterval(() => {
    if (latestState && latestState.startedAt) {
      timerEl.textContent = formatDuration(latestState.startedAt);
    }
  }, 1000);

  noteInput.addEventListener("input", updateSendEnabled);
  noteForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = noteInput.value.trim();
    if (!text || !bridge) return;
    bridge.sendText(text);
    noteInput.value = "";
    updateSendEnabled();
  });

  micBtn.addEventListener("click", () => bridge && bridge.emitAction("toggleMute"));
  speakerBtn.addEventListener("click", () => bridge && bridge.emitAction("toggleSpeakerMute"));
  screenBtn.addEventListener("click", () => bridge && bridge.emitAction("toggleScreenShare"));
  cameraBtn.addEventListener("click", () => bridge && bridge.emitAction("toggleCamera"));
  expandBtn.addEventListener("click", () => bridge && bridge.emitAction("togglePanelExpanded"));
  closeBtn.addEventListener("click", () => bridge && bridge.emitAction("closePanel"));
  stopBtn.addEventListener("click", () => bridge && bridge.emitAction("stopCall"));

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      bridge && bridge.emitAction("closePanel");
    }
  });

  if (bridge && bridge.onRenderState) {
    bridge.onRenderState(applyState);
  }
})();
</script>
</body>
</html>`;
}
