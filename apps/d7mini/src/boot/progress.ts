/** Drives the boot shell in `apps/web/index.html`, which stays up until the web client mounts. */
const element = (part: string) => document.getElementById(`boot-shell-progress${part}`);

export function showProgress(title: string, detail = "", percent?: number): void {
  const panel = element("");
  if (!panel) return;
  panel.hidden = false;
  const titleElement = element("-title");
  if (titleElement) titleElement.textContent = title;
  const count = element("-count");
  if (count) count.textContent = detail;
  const track = element("-track");
  if (track) track.hidden = percent === undefined;
  const done = element("-done");
  if (done) done.style.width = `${percent ?? 0}%`;
}

/** Adds a button under the progress text; returns the function that removes it. */
export function showProgressButton(label: string, pressedLabel: string, onPress: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.style.cssText =
    "margin-top:4px;height:32px;padding:0 14px;border:1px solid color-mix(in srgb,currentColor 24%,transparent);border-radius:6px;background:transparent;color:inherit;font:inherit;font-weight:500;cursor:pointer";
  button.addEventListener("click", () => {
    button.disabled = true;
    button.textContent = pressedLabel;
    onPress();
  });
  element("")?.append(button);
  return () => button.remove();
}
