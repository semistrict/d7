export interface DocumentPickerAsset {
  uri: string;
  name: string;
  mimeType?: string;
  size?: number;
}

export type DocumentPickerResult =
  | { canceled: true; assets: null }
  | { canceled: false; assets: DocumentPickerAsset[] };

export async function getDocumentAsync(options?: {
  type?: string | string[];
  multiple?: boolean;
}): Promise<DocumentPickerResult> {
  if (typeof document === "undefined") return { canceled: true, assets: null };
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    if (options?.multiple) input.multiple = true;
    if (options?.type) {
      input.accept = Array.isArray(options.type) ? options.type.join(",") : options.type;
    }
    input.onchange = () => {
      const files = Array.from(input.files ?? []);
      if (files.length === 0) {
        resolve({ canceled: true, assets: null });
        return;
      }
      resolve({
        canceled: false,
        assets: files.map((file) => ({
          uri: URL.createObjectURL(file),
          name: file.name,
          mimeType: file.type || undefined,
          size: file.size,
        })),
      });
    };
    input.oncancel = () => resolve({ canceled: true, assets: null });
    input.click();
  });
}
