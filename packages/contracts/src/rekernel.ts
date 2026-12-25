/**
 * `window.__rekernel`: the bridge between the browser-hosted Linux runtime (`apps/d7mini`), which
 * boots the environment inside the page, and the web client running on top of it.
 *
 * Every getter returns the same reference until the matching `subscribe` listener fires, so each
 * pair can back a `useSyncExternalStore`.
 */

/** A folder on this computer that Linux can read and write at `path`. */
export interface HostFolderMount {
  /** Absolute path in Linux. */
  readonly path: string;
  /** The folder's own name on this computer. */
  readonly name: string;
  readonly readOnly: boolean;
}

/** A remembered folder that is not mounted: the browser wants a click before giving access again. */
export interface PendingHostFolder extends HostFolderMount {
  /** Why the last attempt to mount it failed; null while it only waits for permission. */
  readonly error: string | null;
}

export interface MountHostFolderOptions {
  /** Mount this folder instead of asking the user to pick one. */
  readonly handle?: FileSystemDirectoryHandle;
  /** Mount at exactly this Linux path. */
  readonly path?: string;
  /** Mount as `<parentPath>/<folder name>`; defaults to `getHostMountParent()`. */
  readonly parentPath?: string;
}

export interface RekernelTailscaleExitNode {
  readonly name: string;
  readonly online: boolean;
}

export interface RekernelTailscaleState {
  /** The user turned Tailscale on; the other fields are only live while it is. */
  readonly enabled: boolean;
  readonly connection:
    | "idle"
    | "starting"
    | "needs-login"
    | "needs-machine-auth"
    | "connecting"
    | "running"
    | "stopped"
    | "logged-out";
  /** Open this page to sign this browser in to the tailnet. */
  readonly signInUrl: string | null;
  readonly error: string | null;
  /** This browser's tailnet addresses. */
  readonly addresses: ReadonlyArray<string>;
  readonly exitNodes: ReadonlyArray<RekernelTailscaleExitNode>;
  readonly selectedExitNode: string | null;
  /** Traffic is going through the selected exit node now. */
  readonly exitNodeUsable: boolean;
  readonly settings: {
    /** Never use the site's own relay: without an exit node, Linux only reaches the tailnet. */
    readonly tailscaleOnly: boolean;
    /** A Headscale server's URL, or empty for Tailscale's own. */
    readonly controlUrl: string;
    readonly controlPublicKey: string;
    /** This browser holds a node key the control server accepted, so no auth key is needed. */
    readonly signedIn: boolean;
  };
}

export interface RekernelTailscaleSettings {
  readonly tailscaleOnly: boolean;
  readonly controlUrl: string;
  readonly controlPublicKey: string;
  /** Used once to sign in, then deleted. */
  readonly authKey: string;
}

export interface RekernelTailscale {
  readonly getSnapshot: () => RekernelTailscaleState;
  readonly subscribe: (listener: () => void) => () => void;
  /** Applies right away; null stops using an exit node. */
  readonly setExitNode: (name: string | null) => void;
  /** Saves the settings, turns Tailscale on, and restarts Linux by reloading the page. */
  readonly connect: (settings: RekernelTailscaleSettings) => Promise<void>;
  /** Turns Tailscale off and reloads; `signOut` also expires and forgets this browser's node key. */
  readonly disconnect: (options: { readonly signOut: boolean }) => Promise<void>;
}

/** `window.__rekernelSetup`: set instead of `__rekernel` until the user has picked a network. */
export interface RekernelSetup {
  /** Saves how Linux reaches the network, null for the site's own relay, and starts it. */
  readonly start: (tailscale: RekernelTailscaleSettings | null) => void;
}

export interface RekernelBridge {
  /** False where the browser has no folder picker (Firefox, Safari). */
  readonly hostDirectoryPickerAvailable: () => boolean;
  /** Resolves null when the user closes the picker. Needs a click when no `handle` is given. */
  readonly mountHostFolder: (options?: MountHostFolderOptions) => Promise<HostFolderMount | null>;
  /** Asks for permission again; false when the user declines. Needs a click. */
  readonly reconnectHostFolder: (path: string) => Promise<boolean>;
  /** Unmounts and forgets the folder. Rejects while something in Linux is still using it. */
  readonly unmountHostFolder: (path: string) => Promise<void>;
  /** Forgets a folder that is not mounted. */
  readonly forgetHostFolder: (path: string) => Promise<void>;
  readonly listHostMounts: () => ReadonlyArray<HostFolderMount>;
  readonly listPendingHostMounts: () => ReadonlyArray<PendingHostFolder>;
  /** The Linux folder new mounts go in. */
  readonly getHostMountParent: () => string;
  readonly setHostMountParent: (path: string) => void;
  readonly subscribeHostMounts: (listener: () => void) => () => void;
  readonly tailscale: RekernelTailscale;
}
