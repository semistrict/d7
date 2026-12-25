/** Folders outlive a reload as file system handles, which only IndexedDB can store. */
const DATABASE = "rekernel_host_mounts_v1";
const STORE = "mounts";
const PARENT_KEY = "rekernel_host_mount_base";

export interface SavedHostFolder {
  readonly path: string;
  readonly name: string;
  readonly readOnly: boolean;
  readonly handle: FileSystemDirectoryHandle;
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const open = indexedDB.open(DATABASE, 1);
  open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: "path" });
  const database = await settled(open);
  try {
    return await settled(run(database.transaction(STORE, mode).objectStore(STORE)));
  } finally {
    database.close();
  }
}

export const loadHostFolders = (): Promise<ReadonlyArray<SavedHostFolder>> =>
  withStore("readonly", (store) => store.getAll());

export const saveHostFolder = (folder: SavedHostFolder) =>
  withStore("readwrite", (store) => store.put({ ...folder, savedAt: Date.now() }));

export const deleteHostFolder = (path: string) =>
  withStore("readwrite", (store) => store.delete(path));

const DEFAULT_PARENT = "/home/agent";

/** Earlier versions saved their own default here when the user mounted a folder. */
const FORMER_DEFAULTS = new Set(["/Users", "/home"]);

export function loadHostMountParent(): string {
  const saved = localStorage.getItem(PARENT_KEY);
  return saved?.startsWith("/") && !FORMER_DEFAULTS.has(saved) ? saved : DEFAULT_PARENT;
}

export const saveHostMountParent = (path: string) => localStorage.setItem(PARENT_KEY, path);
