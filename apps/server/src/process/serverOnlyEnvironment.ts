// The tmux/screen/Zellij keys name the multiplexer pane that launched the server,
// so inheriting them points multiplexer-aware tools at that unrelated pane.
const SERVER_ONLY_KEYS = new Set([
  "PORT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
]);

/** Whether a variable of the server's own environment is wrong for the user's shells and commands. */
export function isServerOnlyEnvironmentKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  return (
    normalizedKey.startsWith("T3CODE_") ||
    normalizedKey.startsWith("VITE_") ||
    SERVER_ONLY_KEYS.has(normalizedKey)
  );
}
