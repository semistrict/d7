import { View, type ViewProps } from "react-native";

export type SFSymbol = string;

export function SymbolView(
  props: ViewProps & { name?: string; size?: number; tintColor?: string },
) {
  return <View style={[{ width: props.size ?? 18, height: props.size ?? 18 }, props.style]} />;
}
