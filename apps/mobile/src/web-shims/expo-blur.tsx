import { View, type ViewProps } from "react-native";

export interface BlurViewProps extends ViewProps {
  intensity?: number;
  tint?: string;
  experimentalBlurMethod?: string;
}

export function BlurView({ style, intensity = 20, ...props }: BlurViewProps) {
  const blurPx = Math.max(0, Math.round((intensity / 100) * 24));
  return (
    <View
      {...props}
      style={[
        style,
        blurPx > 0
          ? ({
              backdropFilter: `blur(${blurPx}px)`,
              WebkitBackdropFilter: `blur(${blurPx}px)`,
            } as unknown as ViewProps["style"])
          : undefined,
      ]}
    />
  );
}
