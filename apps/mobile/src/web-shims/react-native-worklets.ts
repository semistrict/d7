export function scheduleOnUI<Args extends unknown[]>(
  fn: (...args: Args) => void,
  ...args: Args
): void {
  queueMicrotask(() => fn(...args));
}

export function runOnUI<Args extends unknown[]>(fn: (...args: Args) => void) {
  return (...args: Args) => {
    queueMicrotask(() => fn(...args));
  };
}

export function runOnJS<Args extends unknown[], R>(fn: (...args: Args) => R) {
  return (...args: Args) => fn(...args);
}
