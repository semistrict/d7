/** Chromium's permission methods, which TypeScript's DOM library leaves out. */
interface FileSystemHandlePermissionDescriptor {
  readonly mode?: "read" | "readwrite";
}

interface FileSystemHandle {
  queryPermission(descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState>;
  requestPermission(descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState>;
}
