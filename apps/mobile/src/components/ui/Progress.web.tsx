import { View } from "react-native";

import { resolveProgress, type ProgressProps } from "./Progress.types";
import { useControlTheme } from "./useControlTheme";

export type { ProgressProps } from "./Progress.types";

export function Progress(props: ProgressProps) {
  const progress = resolveProgress(props);
  const { colors } = useControlTheme();
  const widthPct = progress === undefined ? 35 : Math.max(0, Math.min(100, progress.now));

  return (
    <View
      className={props.className}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={props.label}
      accessibilityValue={
        progress === undefined ? undefined : { min: 0, max: 100, now: progress.now }
      }
      accessibilityState={{ busy: progress === undefined }}
    >
      <View className="h-1.5 w-full overflow-hidden rounded-full bg-subtle-strong">
        <View
          style={{
            height: "100%",
            width: `${widthPct}%`,
            backgroundColor: colors["--color-primary"],
            borderRadius: 999,
          }}
        />
      </View>
    </View>
  );
}
