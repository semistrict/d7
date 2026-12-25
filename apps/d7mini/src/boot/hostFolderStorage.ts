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

/** Matches this computer's own layout, so paths copied from other tools work in Linux too. */
export function loadHostMountParent(): string {
  const saved = localStorage.getItem(PARENT_KEY);
  if (saved?.startsWith("/")) return saved;
  return navigator.userAgent.includes("Macintosh") ? "/Users" : "/home";
}

export const saveHostMountParent = (path: string) => localStorage.setItem(PARENT_KEY, path);
