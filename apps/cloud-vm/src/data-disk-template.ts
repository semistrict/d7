/** What a disk was made from, as it is stored with the disk. */
export type DataDiskTemplate = "128MiB" | "32GiB";

export function dataDiskTemplate(stored: string | null, diskExists: boolean): DataDiskTemplate {
  if (stored === "128MiB" || stored === "32GiB") return stored;
  if (stored !== null) throw new Error(`Unknown disk template: ${stored}`);
  return diskExists ? "128MiB" : "32GiB";
}
