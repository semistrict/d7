// Connects a stock speedscope page to T3 Code: host colors, WebMCP tools, and a suggested prompt.
const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 });
const context = canvas.getContext("2d", { willReadFrequently: true });

/** speedscope draws with WebGL and only takes hex colors. */
function hex(token) {
  context.clearRect(0, 0, 1, 1);
  context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(token);
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((part) => part.toString(16).padStart(2, "0")).join("")}`;
}

function startSpeedscope(theme) {
  localStorage["speedscope-color-scheme"] = theme === "light" ? "LIGHT" : "DARK";
  window.hostColors = {
    fgPrimaryColor: hex("--foreground"),
    fgSecondaryColor: hex("--muted-foreground"),
    bgPrimaryColor: hex("--background"),
    bgSecondaryColor: hex("--card"),
    altFgPrimaryColor: hex("--foreground"),
    altFgSecondaryColor: hex("--muted-foreground"),
    altBgPrimaryColor: hex("--card"),
    altBgSecondaryColor: hex("--muted"),
    selectionPrimaryColor: hex("--primary"),
    selectionSecondaryColor: hex("--accent"),
  };
  const script = document.createElement("script");
  script.src = "speedscope.js";
  script.onload = async () => {
    registerTools();
    offerOptimize();
    const latest = await (await fetch("/api/profile")).json();
    if (latest) showProfile(latest);
  };
  document.head.append(script);
}

let current = null;

/** speedscope's own way in: drop a profile on the window, then pick a view with its shortcut. */
function showProfile(recorded) {
  current = recorded;
  const { profile, benchmark, msPerQuery } = recorded;
  const transfer = new DataTransfer();
  transfer.items.add(
    new File([JSON.stringify(profile)], `${benchmark} · ${msPerQuery} ms per query.cpuprofile`),
  );
  document.body.firstElementChild.dispatchEvent(
    new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
  );
  showView("left-heavy");
}

const VIEW_KEYS = { "time-order": "1", "left-heavy": "2", sandwich: "3" };
const showView = (view) =>
  window.dispatchEvent(new KeyboardEvent("keypress", { key: VIEW_KEYS[view] }));

const summary = ({ profile, ...rest }) => rest;

function registerTools() {
  const tools = [
    {
      name: "record_profile",
      description:
        "Run this repo's search benchmark under the CPU profiler and show the flamegraph. Returns ms per query (and the previous run's) with the hottest functions. Run it again after a change to compare.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        const response = await fetch("/api/profile", { method: "POST" });
        if (!response.ok) throw new Error(await response.text());
        const recorded = await response.json();
        showProfile(recorded);
        return summary(recorded);
      },
    },
    {
      name: "read_profile",
      description: "Read the profile on screen: ms per query and the hottest functions.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      execute: () => (current ? summary(current) : { recorded: false }),
    },
    {
      name: "show_view",
      description:
        "Switch the view: left-heavy groups identical stacks, time-order is chronological, sandwich lists functions by cost.",
      inputSchema: {
        type: "object",
        required: ["view"],
        properties: { view: { enum: Object.keys(VIEW_KEYS) } },
      },
      execute: ({ view }) => {
        showView(view);
        return { view };
      },
    },
  ];
  for (const tool of tools) document.modelContext.registerTool(tool);
}

/** speedscope prints the selected frame as "name (file:line:column)" at the top of its stack. */
function selectedFunction() {
  for (const element of document.querySelectorAll("div")) {
    const match = /^([\w$]+) \((\S+\.ts:\d+):\d+\)$/.exec(element.textContent);
    if (match) return { name: match[1], file: match[2] };
  }
  return null;
}

function offerOptimize() {
  const button = Object.assign(document.createElement("button"), {
    className: "ask",
    hidden: true,
  });
  let selected = null;
  button.onclick = () => {
    const cost = current.hot.find((entry) => entry.file === selected.file);
    const share = cost ? ` It accounts for ${cost.totalMs} ms of the profile.` : "";
    window.t3SidePanel.suggestPrompt(
      `Make ${selected.name} (${selected.file}) cost less in ${current.benchmark}.${share} Fix how it is called too if that is the real problem. Keep the results identical, then record a new profile to compare.`,
      { label: `Optimize ${selected.name}` },
    );
  };
  document.body.append(button);
  new MutationObserver(() => {
    const next = selectedFunction();
    if (next?.file === selected?.file) return;
    selected = next;
    button.hidden = !next;
    if (next) button.textContent = `Optimize “${next.name}”`;
  }).observe(document.body.firstElementChild, { childList: true, subtree: true });
}

// The theme can arrive before or after this script runs, and speedscope reads it only once.
const { t3SidePanel } = window;
if (Object.keys(t3SidePanel.getThemeTokens()).length > 0) startSpeedscope(t3SidePanel.getTheme());
else {
  const stop = t3SidePanel.onThemeChange((theme) => {
    stop();
    startSpeedscope(theme);
  });
}
