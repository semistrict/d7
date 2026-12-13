import type { ReactNode } from "react";
import { View, type ViewProps } from "react-native";

export const featureFlags = {
  experiment: {
    synchronousScreenUpdatesEnabled: false,
  },
};

export const compatibilityFlags = {
  isNewBackTitleImplementation: false,
};

export const isSearchBarAvailableForCurrentPlatform = false;

export function enableScreens(_shouldEnable?: boolean): void {}
export function screensEnabled(): boolean {
  return false;
}

export function Screen({ children, style, ...props }: ViewProps & Record<string, unknown>) {
  return (
    <View style={[{ flex: 1 }, style]} {...props}>
      {children}
    </View>
  );
}

export function ScreenStack({ children, style, ...props }: ViewProps & Record<string, unknown>) {
  return (
    <View style={[{ flex: 1 }, style]} {...props}>
      {children}
    </View>
  );
}

export const ScreenContainer = ScreenStack;
export const ScreenStackItem = Screen;
export const ScreenFooter = View;
export const ScreenStackHeaderConfig = () => null;
export const ScreenStackHeaderBackButtonImage = () => null;
export const ScreenStackHeaderLeftView = View;
export const ScreenStackHeaderRightView = View;
export const ScreenStackHeaderCenterView = View;
export const ScreenStackHeaderSearchBarView = View;
export const SearchBar = () => null;

export function FullWindowOverlay({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

export function FormSheet({
  isOpen = true,
  children,
}: {
  isOpen?: boolean;
  children?: ReactNode;
  [key: string]: unknown;
}) {
  if (!isOpen) return null;
  return (
    <View
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: 1000,
      }}
    >
      {children}
    </View>
  );
}

export function ScrollViewMarker({ children, style }: ViewProps) {
  return <View style={style}>{children}</View>;
}

export const Split = {
  Host: View,
  Column: View,
  Inspector: View,
};

export const Stack = {
  Host: View,
  Screen: View,
};

export type SearchBarCommands = {
  focus(): void;
  blur(): void;
  clearText(): void;
  toggleCancelButton(flag: boolean): void;
  setText(text: string): void;
  cancelSearch(): void;
};

export type SplitHostCommands = Record<string, unknown>;
export type HeaderBarButtonMailSearchToolbarItem = Record<string, unknown>;
export type HeaderBarButtonSearchBarPlacementItem = { type: "searchBarPlacement" };
