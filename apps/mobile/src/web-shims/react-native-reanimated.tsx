import {
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { Image, ScrollView, Text, View, type StyleProp, type ViewStyle } from "react-native";

export interface SharedValue<T> {
  value: T;
  get?: () => T;
  set?: (v: T | ((prev: T) => T)) => void;
  addListener?: (id: number, listener: (v: T) => void) => void;
  removeListener?: (id: number) => void;
}

export type EntryAnimationsValues = Record<string, number>;
export type LayoutAnimationFunction = (values: Record<string, number>) => {
  initialValues: Record<string, unknown>;
  animations: Record<string, unknown>;
};

export const ReduceMotion = {
  System: "system",
  Always: "always",
  Never: "never",
} as const;

export const Extrapolation = {
  EXTEND: "extend",
  CLAMP: "clamp",
  IDENTITY: "identity",
} as const;

export const Easing = {
  linear: (t: number) => t,
  ease: (t: number) => t,
  quad: (t: number) => t * t,
  cubic: (t: number) => t * t * t,
  sin: (t: number) => 1 - Math.cos((t * Math.PI) / 2),
  exp: (t: number) => (t === 0 ? 0 : Math.pow(2, 10 * (t - 1))),
  in: (fn: (t: number) => number) => fn,
  out: (fn: (t: number) => number) => (t: number) => 1 - fn(1 - t),
  inOut: (fn: (t: number) => number) => fn,
  bezier: () => (t: number) => t,
  poly: () => (t: number) => t,
  back: () => (t: number) => t,
  elastic: () => (t: number) => t,
  bounce: (t: number) => t,
};

function makeBuilder() {
  const proxy: Record<string, unknown> = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then") return undefined;
        return (..._args: unknown[]) => proxy;
      },
    },
  );
  return proxy;
}

export const FadeIn = makeBuilder();
export const FadeOut = makeBuilder();
export const FadeInUp = makeBuilder();
export const FadeInDown = makeBuilder();
export const FadeOutUp = makeBuilder();
export const FadeOutDown = makeBuilder();
export const SlideInDown = makeBuilder();
export const SlideOutDown = makeBuilder();
export const Layout = makeBuilder();
export const LinearTransition = makeBuilder();

export function cubicBezier(_x1: number, _y1: number, _x2: number, _y2: number) {
  return (t: number) => t;
}

let activeTracker: Set<SharedValue<unknown>> | null = null;
let nextSubscriptionId = 1;

export function makeMutable<T>(initialValue: T): SharedValue<T> {
  const listeners = new Map<number, (v: T) => void>();
  let current = initialValue;
  const shared: SharedValue<T> = {
    get value() {
      activeTracker?.add(shared as SharedValue<unknown>);
      return current;
    },
    set value(next: T) {
      if (Object.is(current, next)) return;
      current = next;
      for (const cb of listeners.values()) cb(next);
    },
    get: () => {
      activeTracker?.add(shared as SharedValue<unknown>);
      return current;
    },
    set: (next) => {
      shared.value = typeof next === "function" ? (next as (prev: T) => T)(current) : next;
    },
    addListener: (id, cb) => {
      listeners.set(id, cb);
    },
    removeListener: (id) => {
      listeners.delete(id);
    },
  };
  return shared;
}

function trackReads<T>(fn: () => T): {
  readonly value: T;
  readonly reads: ReadonlySet<SharedValue<unknown>>;
} {
  const reads = new Set<SharedValue<unknown>>();
  const prev = activeTracker;
  activeTracker = reads;
  try {
    return { value: fn(), reads };
  } finally {
    activeTracker = prev;
  }
}

function useTrackSharedValues<T>(updater: () => T, fallback: T): T {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const trackedRef = useRef<ReadonlySet<SharedValue<unknown>>>(new Set());
  const [subscriptionId] = useState(() => nextSubscriptionId++);

  let computed = fallback;
  let reads: ReadonlySet<SharedValue<unknown>> = new Set();
  try {
    const result = trackReads(updater);
    computed = result.value;
    reads = result.reads;
  } catch {
    computed = fallback;
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes web Reanimated derived/style hooks to SharedValues read during render
  useEffect(() => {
    const prev = trackedRef.current;
    for (const shared of prev) {
      if (!reads.has(shared)) shared.removeListener?.(subscriptionId);
    }
    for (const shared of reads) {
      shared.addListener?.(subscriptionId, bump);
    }
    trackedRef.current = reads;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up SharedValue listeners on unmount
  useEffect(() => {
    return () => {
      for (const shared of trackedRef.current) {
        shared.removeListener?.(subscriptionId);
      }
      trackedRef.current = new Set();
    };
  }, [subscriptionId]);

  return computed;
}

export function useSharedValue<T>(initialValue: T): SharedValue<T> {
  const [shared] = useState(() => makeMutable(initialValue));
  return shared;
}

export function useScrollViewOffset(
  _aref?: unknown,
  _initialRef?: SharedValue<number>,
): SharedValue<number> {
  return useSharedValue(0);
}

export function useDerivedValue<T>(updater: () => T, _deps?: unknown[]): SharedValue<T> {
  const computed = useTrackSharedValues(updater, undefined as T);
  const shared = useSharedValue<T>(computed);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes web Reanimated derived SharedValue with tracked output
  useEffect(() => {
    shared.set?.(computed);
  }, [shared, computed]);
  return shared;
}

export function useAnimatedStyle<T extends StyleProp<ViewStyle>>(
  updater: () => T,
  _deps?: unknown[],
): T {
  return useTrackSharedValues(updater, {} as T);
}

export function useAnimatedProps<T extends Record<string, unknown>>(
  updater: () => T,
  _deps?: unknown[],
): T {
  return useTrackSharedValues(updater, {} as T);
}

export function useAnimatedReaction<T>(
  prepare: () => T,
  react: (prepared: T, previous: T | null) => void,
  _deps?: unknown[],
): void {
  const prevRef = useRef<T | null>(null);
  const next = useTrackSharedValues(prepare, undefined as T);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs Reanimated reaction callback on web when tracked value changes
  useEffect(() => {
    if (!Object.is(next, prevRef.current)) {
      const previous = prevRef.current;
      prevRef.current = next;
      react(next, previous);
    }
  }, [next, react]);
}

export function withTiming<T>(
  toValue: T,
  _config?: unknown,
  callback?: (finished?: boolean) => void,
): T {
  if (callback) queueMicrotask(() => callback(true));
  return toValue;
}

export function withSpring<T>(
  toValue: T,
  _config?: unknown,
  callback?: (finished?: boolean) => void,
): T {
  if (callback) queueMicrotask(() => callback(true));
  return toValue;
}

export function withDelay<T>(_delayMs: number, delayedAnimation: T): T {
  return delayedAnimation;
}

export function withSequence<T>(...animations: T[]): T {
  return animations[animations.length - 1]!;
}

export function withRepeat<T>(animation: T): T {
  return animation;
}

export function cancelAnimation(_sharedValue: SharedValue<unknown>): void {}

export function interpolate(
  value: number,
  inputRange: readonly number[],
  outputRange: readonly number[],
  extrapolation?: string | { extrapolateLeft?: string; extrapolateRight?: string },
): number {
  if (inputRange.length < 2 || outputRange.length < 2) return outputRange[0] ?? value;
  const clampLeft =
    extrapolation === "clamp" ||
    (typeof extrapolation === "object" && extrapolation.extrapolateLeft === "clamp");
  const clampRight =
    extrapolation === "clamp" ||
    (typeof extrapolation === "object" && extrapolation.extrapolateRight === "clamp");
  if (value <= inputRange[0]!) {
    if (clampLeft) return outputRange[0]!;
  }
  const last = inputRange.length - 1;
  if (value >= inputRange[last]!) {
    if (clampRight) return outputRange[last]!;
  }
  for (let i = 0; i < last; i++) {
    const inMin = inputRange[i]!;
    const inMax = inputRange[i + 1]!;
    if (value <= inMax || i === last - 1) {
      const span = inMax - inMin;
      const ratio = span === 0 ? 0 : (value - inMin) / span;
      return outputRange[i]! + ratio * (outputRange[i + 1]! - outputRange[i]!);
    }
  }
  return outputRange[last]!;
}

export function runOnJS<Args extends unknown[], R>(fn: (...args: Args) => R) {
  return (...args: Args) => fn(...args);
}

export function runOnUI<Args extends unknown[]>(fn: (...args: Args) => void) {
  return (...args: Args) => {
    queueMicrotask(() => fn(...args));
  };
}

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to browser prefers-reduced-motion media query
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(mq.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);
  return reduced;
}

export function createAnimatedComponent<P extends object>(
  Component: ComponentType<P>,
): ComponentType<
  P & { entering?: unknown; exiting?: unknown; layout?: unknown; animatedProps?: unknown }
> {
  return function AnimatedWrapper({
    entering: _entering,
    exiting: _exiting,
    layout: _layout,
    animatedProps: _animatedProps,
    ...rest
  }: P & { entering?: unknown; exiting?: unknown; layout?: unknown; animatedProps?: unknown }) {
    return <Component {...(rest as P)} />;
  };
}

export function useAnimatedScrollHandler(_handlers: unknown) {
  return useMemo(() => () => {}, []);
}

export function useAnimatedRef<T = unknown>() {
  return useRef<T | null>(null);
}

export function clamp(value: number, lowerBound: number, upperBound: number): number {
  return Math.min(Math.max(value, lowerBound), upperBound);
}

export function scrollTo() {}
export function measure() {
  return null;
}

const Animated = {
  View: createAnimatedComponent(View),
  Text: createAnimatedComponent(Text),
  Image: createAnimatedComponent(Image),
  ScrollView: createAnimatedComponent(ScrollView),
  FlatList: createAnimatedComponent(
    ScrollView as unknown as ComponentType<{ children?: ReactNode }>,
  ),
  createAnimatedComponent,
};

export default Animated;
