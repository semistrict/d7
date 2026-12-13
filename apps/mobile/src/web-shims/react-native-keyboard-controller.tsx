import { useMemo, type ReactNode } from "react";
import { ScrollView, View, type ScrollViewProps, type ViewProps } from "react-native";

export function KeyboardProvider({
  children,
}: {
  children?: ReactNode;
  statusBarTranslucent?: boolean;
}) {
  return <>{children}</>;
}

export function KeyboardChatScrollView(props: ScrollViewProps & Record<string, unknown>) {
  return <ScrollView {...props} />;
}

// oxlint-disable-next-line t3code/no-hookless-use-function -- Web no-op shim matching react-native-keyboard-controller's hook export
export function useKeyboardHandler(_handlers: unknown, _deps?: unknown[]): void {}

export function KeyboardAvoidingView({
  children,
  behavior: _behavior,
  automaticOffset: _automaticOffset,
  keyboardVerticalOffset: _offset,
  ...props
}: ViewProps & {
  behavior?: string;
  automaticOffset?: boolean;
  keyboardVerticalOffset?: number;
}) {
  return <View {...props}>{children}</View>;
}

export function KeyboardStickyView({
  children,
  offset: _offset,
  ...props
}: ViewProps & { offset?: unknown }) {
  return <View {...props}>{children}</View>;
}

export interface KeyboardState {
  isVisible: boolean;
  height: number;
  duration: number;
  timestamp: number;
  target: number;
  type: string;
  appearance: string;
}

const DEFAULT_KEYBOARD_STATE: KeyboardState = {
  isVisible: false,
  height: 0,
  duration: 0,
  timestamp: 0,
  target: -1,
  type: "default",
  appearance: "default",
};

export function useKeyboardState<T = KeyboardState>(selector?: (state: KeyboardState) => T): T {
  return useMemo(
    () => (selector ? selector(DEFAULT_KEYBOARD_STATE) : (DEFAULT_KEYBOARD_STATE as T)),
    [selector],
  );
}

export function useReanimatedKeyboardAnimation() {
  return useMemo(
    () => ({
      height: { value: 0 },
      progress: { value: 0 },
    }),
    [],
  );
}

export const KeyboardController = {
  dismiss: async () => {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  },
  setInputMode: () => {},
  setDefaultMode: () => {},
  isVisible: () => false,
  state: () => DEFAULT_KEYBOARD_STATE,
  preload: () => {},
};

export const KeyboardEvents = {
  addListener: (_name: string, _cb: (e: KeyboardState) => void) => ({
    remove: () => {},
  }),
};
