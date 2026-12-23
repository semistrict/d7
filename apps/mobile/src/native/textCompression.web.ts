// The browser cache lives in memory, so its text stays as is and nothing is ever compressed.
export const compressText = async (text: string) => text;
export const decompressText = async (_data: Uint8Array) => null;
