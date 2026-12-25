import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "./AppActivityIndicator";
import { AppText } from "./AppText";
import { OverlayPortal } from "./OverlayPortal";
import { SheetOpenContext } from "./SheetOpenContext";
import { SymbolView } from "./AppSymbol";
import type { SheetProps } from "./Sheet.types";

export type { SheetProps } from "./Sheet.types";

export function Sheet(props: SheetProps) {
  const gt = useGT();
  const { pages = [] } = props;
  const page = pages.at(-1);
  const confirm = page ? page.confirm : props.confirm;
  const close = () => {
    if (!props.dismissDisabled) (props.onCloseRequest ?? props.onClose)();
  };
  const isOpen = props.open !== false;
  const onClosed = useEffectEvent(props.onClose);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native sheets report a close from code once they have left the screen; this one leaves at once
  useEffect(() => {
    if (!isOpen) onClosed();
  }, [isOpen]);
  if (!isOpen) return null;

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
          style={{ maxHeight: "88%", minHeight: 240, height: props.fullHeight ? "88%" : undefined }}
        >
          <View className="flex-row items-center justify-between gap-2 border-b border-border px-4 py-3">
            {page ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Back`}
                onPress={page.onBack}
                className="size-8 items-center justify-center rounded-full bg-subtle active:opacity-70"
              >
                <SymbolView name="chevron.left" size={16} tintColorClassName="accent-foreground" />
              </Pressable>
            ) : null}
            <AppText className="flex-1 text-lg font-t3-bold text-foreground" numberOfLines={1}>
              {page ? page.title : props.title}
            </AppText>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={props.confirm ? gt`Cancel` : gt`Close ${{ title: props.title }}`}
              disabled={props.dismissDisabled}
              onPress={close}
              className="size-8 items-center justify-center rounded-full bg-subtle active:opacity-70"
            >
              <SymbolView name="xmark" size={16} tintColorClassName="accent-foreground" />
            </Pressable>
            {confirm ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={confirm.label}
                accessibilityState={{ busy: confirm.loading, disabled: confirm.disabled }}
                disabled={confirm.disabled || confirm.loading}
                onPress={confirm.onPress}
                className="size-8 items-center justify-center rounded-full bg-subtle active:opacity-70 disabled:opacity-40"
              >
                {confirm.loading ? (
                  <AppActivityIndicator colorClassName="accent-prominent-action" />
                ) : (
                  <SymbolView name="checkmark" size={16} tintColorClassName="accent-foreground" />
                )}
              </Pressable>
            ) : null}
          </View>
          <View className="flex-1">
            <SheetOpenContext value={true}>
              {/* Stays mounted under a page, so the form keeps its scroll position. */}
              <View className={page ? "hidden" : "flex-1"}>{props.children}</View>
              {pages.map((entry) => (
                <View key={entry.key} className={entry === page ? "flex-1" : "hidden"}>
                  {entry.children}
                </View>
              ))}
            </SheetOpenContext>
          </View>
        </View>
      </View>
    </OverlayPortal>
  );
}
