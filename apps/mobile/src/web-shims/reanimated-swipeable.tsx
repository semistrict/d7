import { useImperativeHandle, type ReactNode, type Ref } from "react";
import { View, type ViewProps } from "react-native";

export interface SwipeableMethods {
  close(): void;
  openLeft(): void;
  openRight(): void;
  reset(): void;
}

export default function ReanimatedSwipeable({
  ref,
  children,
  containerStyle,
  childrenContainerStyle,
}: {
  ref?: Ref<SwipeableMethods>;
  children?: ReactNode;
  containerStyle?: ViewProps["style"];
  childrenContainerStyle?: ViewProps["style"];
  [key: string]: unknown;
}) {
  useImperativeHandle(
    ref,
    () => ({
      close: () => {},
      openLeft: () => {},
      openRight: () => {},
      reset: () => {},
    }),
    [],
  );
  return (
    <View style={containerStyle}>
      <View style={childrenContainerStyle}>{children}</View>
    </View>
  );
}
