export const NitroModules = {
  hasHybridObject: (_name: string) => false,
  createHybridObject: <T = unknown>(_name: string): T => {
    throw new Error("NitroModules are not available on web");
  },
};
