export interface ImagePickerAsset {
  uri: string;
  width: number;
  height: number;
  fileName?: string | null;
  mimeType?: string;
  fileSize?: number;
  type?: "image" | "video";
}

export type ImagePickerResult =
  | { canceled: true; assets: null }
  | { canceled: false; assets: ImagePickerAsset[] };

export const MediaTypeOptions = {
  All: "All",
  Videos: "Videos",
  Images: "Images",
} as const;

export async function requestMediaLibraryPermissionsAsync() {
  return { granted: true, status: "granted", canAskAgain: true };
}

export async function requestCameraPermissionsAsync() {
  return { granted: false, status: "denied", canAskAgain: false };
}

export async function launchImageLibraryAsync(options?: {
  allowsMultipleSelection?: boolean;
}): Promise<ImagePickerResult> {
  if (typeof document === "undefined") return { canceled: true, assets: null };
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    if (options?.allowsMultipleSelection) input.multiple = true;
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
          width: 0,
          height: 0,
          fileName: file.name,
          mimeType: file.type || "image/png",
          fileSize: file.size,
          type: "image",
        })),
      });
    };
    input.oncancel = () => resolve({ canceled: true, assets: null });
    input.click();
  });
}

export async function launchCameraAsync(): Promise<ImagePickerResult> {
  return { canceled: true, assets: null };
}
