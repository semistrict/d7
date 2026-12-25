/** Set by the browser-hosted runtime (`apps/d7mini`) before it loads the web client. */
export const rekernel = typeof window === "undefined" ? undefined : window.__rekernel;

/** Folders on this computer can be mounted into the primary environment, which runs in this page. */
export const canMountHostFolders = rekernel?.hostDirectoryPickerAvailable() ?? false;
