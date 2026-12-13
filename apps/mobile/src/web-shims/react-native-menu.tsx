import type { ReactNode } from "react";
import { View, type ViewProps } from "react-native";

export interface MenuAction {
  id?: string;
  title: string;
  subtitle?: string;
  image?: string;
  imageColor?: unknown;
  attributes?: {
    destructive?: boolean;
    disabled?: boolean;
    hidden?: boolean;
  };
  state?: "on" | "off" | "mixed";
  displayInline?: boolean;
  subactions?: MenuAction[];
}

export interface NativeActionEvent {
  nativeEvent: { event: string };
}

export interface MenuComponentProps extends ViewProps {
  title?: string;
  actions: readonly MenuAction[];
  onPressAction?: (event: NativeActionEvent) => void;
  shouldOpenOnLongPress?: boolean;
  themeVariant?: "light" | "dark";
  onOpenMenu?: () => void;
  onCloseMenu?: () => void;
  onMenuInteractionStart?: () => void;
  children?: ReactNode;
}

export function MenuView({ children, style, ...rest }: MenuComponentProps) {
  return (
    <View style={style} {...rest}>
      {children}
    </View>
  );
}
