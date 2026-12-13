export const Accelerometer = {
  setUpdateInterval: (_intervalMs: number) => {},
  addListener: (_cb: (data: { x: number; y: number; z: number }) => void) => ({
    remove: () => {},
  }),
  isAvailableAsync: async () => false,
};
