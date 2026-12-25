/** Mounts folders from this computer into Linux over 9P. */
import type {
  HostFolderMount,
  MountHostFolderOptions,
  PendingHostFolder,
  RekernelBridge,
} from "@t3tools/contracts/rekernel";
import type { KernelHandle, Mount } from "unkernel/web";
import { browserDirFs, hostDirectoryPickerAvailable, pickHostDirectory } from "unkernel/web";

import { hostFolderPath, normalizeGuestPath, parentOf, unusedPath } from "./guestPath.ts";
import {
  deleteHostFolder,
  loadHostFolders,
  loadHostMountParent,
  saveHostFolder,
  saveHostMountParent,
  type SavedHostFolder,
} from "./hostFolderStorage.ts";
import { Observable } from "./observable.ts";

type HostFolder = SavedHostFolder &
  ({ readonly mount: Mount } | { readonly mount: null; readonly error: string | null });

/** The user that `guest/init.c` sets up. */
const AGENT = { uid: 1000, gid: 1000 } as const;

interface HostFolderState {
  readonly mounted: ReadonlyArray<HostFolderMount>;
  readonly pending: ReadonlyArray<PendingHostFolder>;
  readonly parentPath: string;
}

const accessMode = (folder: SavedHostFolder) =>
  ({ mode: folder.readOnly ? "read" : "readwrite" }) as const;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const describe = ({ path, name, readOnly }: SavedHostFolder): HostFolderMount => ({
  path,
  name,
  readOnly,
});

export class HostFolders {
  readonly #linux: Pick<KernelHandle, "mount" | "exec">;
  readonly #folders = new Map<string, HostFolder>();
  readonly #state = new Observable<HostFolderState>({
    mounted: [],
    pending: [],
    parentPath: loadHostMountParent(),
  });

  constructor(linux: Pick<KernelHandle, "mount" | "exec">) {
    this.#linux = linux;
  }

  /** Mounts every remembered folder the browser still gives access to; the others stay pending. */
  async restore(): Promise<void> {
    for (const folder of await loadHostFolders()) {
      this.#folders.set(folder.path, { ...folder, mount: null, error: null });
    }
    await this.#mountPermitted();
    this.#publish();
  }

  readonly bridge = {
    hostDirectoryPickerAvailable,
    mountHostFolder: (options) => this.#add(options ?? {}),
    reconnectHostFolder: (path) => this.#reconnect(path),
    unmountHostFolder: (path) => this.#remove(path),
    forgetHostFolder: (path) => this.#remove(path),
    listHostMounts: () => this.#state.get().mounted,
    listPendingHostMounts: () => this.#state.get().pending,
    getHostMountParent: () => this.#state.get().parentPath,
    setHostMountParent: (path) => this.#setParent(path),
    subscribeHostMounts: this.#state.subscribe,
  } satisfies Omit<RekernelBridge, "tailscale">;

  async #add(options: MountHostFolderOptions): Promise<HostFolderMount | null> {
    const handle = options.handle ?? (await this.#pick());
    if (handle === null) return null;
    const known = await this.#find(handle);
    if (known !== null) {
      // The picker just gave access again, so a folder that waited for it can mount.
      if (known.mount === null) await this.#mount(known);
      return describe(known);
    }
    const wanted =
      options.path === undefined
        ? hostFolderPath(options.parentPath ?? this.#state.get().parentPath, handle.name)
        : normalizeGuestPath(options.path);
    const folder: SavedHostFolder = {
      path: await unusedPath(
        wanted,
        async (path) => this.#folders.has(path) || (await this.#exists(path)),
      ),
      name: handle.name,
      readOnly: false,
      handle,
    };
    await this.#mount(folder);
    await saveHostFolder(folder);
    this.#setParent(parentOf(folder.path));
    return describe(folder);
  }

  /** A mount hides what Linux has at its path, and unmounting removes the directory there. */
  async #exists(path: string): Promise<boolean> {
    const { exitCode } = await this.#linux.exec("/bin/ls", ["-d", path]);
    return exitCode === 0;
  }

  async #pick(): Promise<FileSystemDirectoryHandle | null> {
    try {
      return await pickHostDirectory({ mode: "readwrite" });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return null;
      throw error;
    }
  }

  async #find(handle: FileSystemDirectoryHandle): Promise<HostFolder | null> {
    for (const folder of this.#folders.values()) {
      if (await folder.handle.isSameEntry(handle)) return folder;
    }
    return null;
  }

  async #reconnect(path: string): Promise<boolean> {
    const folder = this.#folders.get(path);
    if (!folder) throw new Error(`${path} is not a remembered folder.`);
    if (folder.mount !== null) return true;
    if ((await folder.handle.requestPermission(accessMode(folder))) !== "granted") return false;
    await this.#mount(folder);
    // Chrome gives back every folder the site had with one answer.
    void this.#mountPermitted();
    return true;
  }

  async #mountPermitted(): Promise<void> {
    await Promise.all(
      [...this.#folders.values()].map(async (folder) => {
        if (folder.mount !== null) return;
        if ((await folder.handle.queryPermission(accessMode(folder))) !== "granted") return;
        await this.#mount(folder).catch(() => {});
      }),
    );
  }

  /** Serialized per path by Linux itself: a second mount there fails with EBUSY. */
  async #mount(folder: SavedHostFolder): Promise<void> {
    const { path, name, readOnly, handle } = folder;
    const saved = { path, name, readOnly, handle };
    try {
      // The server and its terminals run as `agent`, and Git trusts only its own user's repositories.
      const files = browserDirFs(handle, { readOnly, ...AGENT });
      const mount = await this.#linux.mount(path, files, { readOnly, inodes: "path" });
      this.#folders.set(path, { ...saved, mount });
    } catch (error) {
      // A new folder that never mounted is not remembered.
      if (this.#folders.get(path)?.mount === null) {
        this.#folders.set(path, { ...saved, mount: null, error: errorMessage(error) });
        this.#publish();
      }
      throw error;
    }
    this.#publish();
  }

  async #remove(path: string): Promise<void> {
    await this.#folders.get(path)?.mount?.unmount();
    // Mounting made this directory, which is empty again now.
    await this.#linux.exec("/bin/rmdir", [path]);
    this.#folders.delete(path);
    this.#publish();
    await deleteHostFolder(path);
  }

  #setParent(path: string): void {
    const parentPath = normalizeGuestPath(path);
    saveHostMountParent(parentPath);
    this.#state.set({ ...this.#state.get(), parentPath });
  }

  #publish(): void {
    const mounted: HostFolderMount[] = [];
    const pending: PendingHostFolder[] = [];
    for (const folder of this.#folders.values()) {
      if (folder.mount !== null) mounted.push(describe(folder));
      else pending.push({ ...describe(folder), error: folder.error });
    }
    this.#state.set({ ...this.#state.get(), mounted, pending });
  }
}
