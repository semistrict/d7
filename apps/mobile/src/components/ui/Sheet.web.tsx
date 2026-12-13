import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText } from "./AppText";
import { OverlayPortal } from "./OverlayPortal";
import { SheetOpenContext } from "./SheetOpenContext";
import { SymbolView } from "./AppSymbol";
import type { SheetProps } from "./Sheet.types";

export type { SheetProps } from "./Sheet.types";

export function Sheet(props: SheetProps) {
  const gt = useGT();
  const close = () => {
    if (!props.dismissDisabled) props.onClose();
  };

  return (
    <OverlayPortal>
      <View
        className="flex-1 justify-end sm:items-center sm:justify-center sm:p-6"
        style={{ backgroundColor: "rgba(0,0,0,0.5)", zIndex: 1300 }}
      >
        <Pressable
          onPress={close}
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
        />
        <View
          className="w-full max-w-lg overflow-hidden rounded-t-3xl sm:rounded-2xl border border-border bg-sheet"
          style={{ maxHeight: "88%", minHeight: 240 }}
        >
          <View className="flex-row items-center justify-between border-b border-border px-4 py-3">
            <AppText className="flex-1 text-lg font-t3-bold text-foreground" numberOfLines={1}>
              {props.title}
            </AppText>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close ${{ title: props.title }}`}
              disabled={props.dismissDisabled}
              onPress={close}
              className="size-8 items-center justify-center rounded-full bg-subtle active:opacity-70"
            >
              <SymbolView name="xmark" size={16} tintColorClassName="accent-foreground" />
            </Pressable>
          </View>
          <View className="flex-1">
            <SheetOpenContext value={true}>{props.children}</SheetOpenContext>
          </View>
        </View>
      </View>
    </OverlayPortal>
  );
}
