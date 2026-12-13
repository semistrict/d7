import { View, type ViewProps } from "react-native";

export function isGlassEffectAPIAvailable(): boolean {
  return false;
}

export function GlassView({
  glassEffectStyle: _glassEffectStyle,
  tintColor: _tintColor,
  colorScheme: _colorScheme,
  isInteractive: _isInteractive,
  ...props
}: ViewProps & {
  glassEffectStyle?: string;
  tintColor?: string;
  colorScheme?: string;
  isInteractive?: boolean;
}) {
  return <View {...props} />;
}

export function GlassContainer({ spacing: _spacing, ...props }: ViewProps & { spacing?: number }) {
  return <View {...props} />;
}
