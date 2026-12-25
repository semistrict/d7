/** Loads the web client's own script; the build replaces it in the page with the boot layer's. */
export async function startWebClient(): Promise<void> {
  const entry = document.querySelector<HTMLMetaElement>('meta[name="rekernel-app-entry"]')?.content;
  if (!entry) throw new Error("This page was built without the web client.");
  await import(/* @vite-ignore */ entry);
}
