// React Native and react-native-web expect Node/Metro globals (`global`, `__DEV__`, `process`,
// `setImmediate`) before any module evaluates.
const g = globalThis as unknown as {
  global?: typeof globalThis;
  __DEV__?: boolean;
  process?: { env?: Record<string, string | undefined> };
  setImmediate?: (
    fn: (...args: unknown[]) => void,
    ...args: unknown[]
  ) => ReturnType<typeof setTimeout>;
  clearImmediate?: (id: ReturnType<typeof setTimeout>) => void;
};

if (typeof g.global === "undefined") {
  g.global = globalThis;
}
if (typeof g.__DEV__ === "undefined") {
  g.__DEV__ = process.env.NODE_ENV !== "production";
}
if (!g.process) {
  g.process = { env: {} };
}
if (typeof g.setImmediate === "undefined") {
  g.setImmediate = (fn, ...args) => setTimeout(() => fn(...args), 0);
  g.clearImmediate = (id) => clearTimeout(id);
}
