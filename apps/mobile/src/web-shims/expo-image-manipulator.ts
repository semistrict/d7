export const SaveFormat = {
  JPEG: "jpeg",
  PNG: "png",
  WEBP: "webp",
} as const;

export interface ImageRef {
  width: number;
  height: number;
  saveAsync(options?: unknown): Promise<{ uri: string; width: number; height: number }>;
  release(): void;
}

export interface ImageManipulatorContext {
  resize(size: { width?: number; height?: number }): ImageManipulatorContext;
  renderAsync(): Promise<ImageRef>;
  release(): void;
}

export const ImageManipulator = {
  manipulate(uri: string): ImageManipulatorContext {
    const ctx: ImageManipulatorContext = {
      resize() {
        return ctx;
      },
      async renderAsync() {
        return {
          width: 0,
          height: 0,
          async saveAsync() {
            return { uri, width: 0, height: 0 };
          },
          release() {},
        };
      },
      release() {},
    };
    return ctx;
  },
};

export async function manipulateAsync(uri: string) {
  return { uri, width: 0, height: 0 };
}
