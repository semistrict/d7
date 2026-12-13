import { View } from "react-native";

import { AppText } from "./AppText";
import { SymbolView } from "./AppSymbol";
import type { SliderRowProps } from "./SliderRow.types";
import { useControlTheme } from "./useControlTheme";

export type { SliderRowProps } from "./SliderRow.types";

export function SliderRow(props: SliderRowProps) {
  const { colors } = useControlTheme();

  return (
    <View className={props.disabled ? "gap-1 p-4 opacity-[0.45]" : "gap-1 p-4"}>
      <View className="flex-row items-center gap-4">
        <SymbolView name={props.icon} size={22} tintColorClassName="accent-icon" />
        <AppText className="flex-1 text-lg text-foreground">{props.label}</AppText>
        <AppText className="text-base font-t3-medium text-foreground-muted">
          {props.valueLabel}
        </AppText>
      </View>
      <View className="flex-row items-center gap-3">
        {props.minimumIcon ? (
          <SymbolView name={props.minimumIcon} size={15} tintColorClassName="accent-icon-muted" />
        ) : null}
        <View style={{ flex: 1, height: 36, justifyContent: "center" }}>
          <input
            type="range"
            aria-label={props.label}
            min={props.min}
            max={props.max}
            step={props.step}
            value={props.value}
            disabled={Boolean(props.disabled)}
            onChange={(event) => props.onChange(Number(event.currentTarget.value))}
            style={{
              width: "100%",
              accentColor: colors["--color-primary"],
              cursor: props.disabled ? "not-allowed" : "pointer",
            }}
          />
        </View>
        {props.maximumIcon ? (
          <SymbolView name={props.maximumIcon} size={22} tintColorClassName="accent-icon-muted" />
        ) : null}
      </View>
    </View>
  );
}
