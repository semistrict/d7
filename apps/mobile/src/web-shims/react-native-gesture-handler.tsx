import { useMemo, type ReactNode } from "react";
import { View, type ViewProps } from "react-native";

export const PointerType = {
  TOUCH: 0,
  STYLUS: 1,
  MOUSE: 2,
  KEY: 3,
  OTHER: 4,
} as const;

export const State = {
  UNDETERMINED: 0,
  FAILED: 1,
  BEGAN: 2,
  CANCELLED: 3,
  ACTIVE: 4,
  END: 5,
} as const;

function makeChainableGesture() {
  const gesture: Record<string, unknown> = {};
  const proxy: Record<string, unknown> = new Proxy(gesture, {
    get(_target, prop) {
      if (prop === "then") return undefined;
      return (..._args: unknown[]) => proxy;
    },
  });
  return proxy;
}

export const Gesture = {
  Pan: makeChainableGesture,
  Tap: makeChainableGesture,
  LongPress: makeChainableGesture,
  Pinch: makeChainableGesture,
  Rotation: makeChainableGesture,
  Fling: makeChainableGesture,
  Native: makeChainableGesture,
  Manual: makeChainableGesture,
  Hover: makeChainableGesture,
  Race: (..._gestures: unknown[]) => makeChainableGesture(),
  Simultaneous: (..._gestures: unknown[]) => makeChainableGesture(),
  Exclusive: (..._gestures: unknown[]) => makeChainableGesture(),
};

export function usePanGesture(_config?: unknown) {
  return useMemo(() => makeChainableGesture(), []);
}

export function useNativeGesture(_config?: unknown) {
  return useMemo(() => makeChainableGesture(), []);
}

export function GestureHandlerRootView({ children, style, ...props }: ViewProps) {
  return (
    <View style={[{ flex: 1 }, style]} {...props}>
      {children}
    </View>
  );
}

export function GestureDetector({ children }: { gesture?: unknown; children?: ReactNode }) {
  return <>{children}</>;
}
