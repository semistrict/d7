import type { MenuAction } from "@react-native-menu/menu";
import { cloneElement, isValidElement, useState, type ReactElement } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import type { MenuProps } from "./Menu.types";
import { OverlayPortal } from "./OverlayPortal";

interface FlatMenuAction {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly icon?: string;
  readonly selected?: boolean;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
}

function flattenActions(actions: readonly MenuAction[]): FlatMenuAction[] {
  const out: FlatMenuAction[] = [];
  for (const action of actions) {
    if (action.attributes?.hidden) continue;
    if (action.subactions?.length) {
      out.push(...flattenActions(action.subactions));
      continue;
    }
    if (!action.id) continue;
    out.push({
      id: action.id,
      title: action.title,
      subtitle: action.subtitle,
      icon: action.image,
      selected: action.state === "on",
      destructive: action.attributes?.destructive,
      disabled: action.attributes?.disabled,
    });
  }
  return out;
}

export function Menu(props: MenuProps) {
  const [open, setOpen] = useState(false);

  const openMenu = () => {
    setOpen(true);
    props.onOpenMenu?.();
  };

  const closeMenu = () => {
    setOpen(false);
    props.onCloseMenu?.();
  };

  const trigger =
    props.shouldOpenOnLongPress && isValidElement(props.children) ? (
      cloneElement(
        props.children as ReactElement<{
          onLongPress?: () => void;
          onContextMenu?: (e: { preventDefault(): void }) => void;
        }>,
        {
          onLongPress: openMenu,
          onContextMenu: (event: { preventDefault(): void }) => {
            event.preventDefault();
            openMenu();
          },
        },
      )
    ) : (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel ?? props.title}
        onPress={openMenu}
        className={props.className}
        style={props.style}
      >
        {props.children}
      </Pressable>
    );

  const items = open ? flattenActions(props.actions) : [];

  return (
    <>
      {trigger}
      {open ? (
        <OverlayPortal>
          <View
            className="flex-1 items-center justify-end sm:justify-center p-4"
            style={{ backgroundColor: "rgba(0,0,0,0.45)", zIndex: 1400 }}
          >
            <Pressable
              onPress={closeMenu}
              style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
            />
            <View className="w-full max-w-xs overflow-hidden rounded-2xl border border-border bg-sheet">
              {props.title ? (
                <View className="border-b border-border px-4 py-3">
                  <AppText className="text-sm font-t3-semibold text-foreground-muted">
                    {props.title}
                  </AppText>
                </View>
              ) : null}
              <ScrollView style={{ maxHeight: 360 }}>
                {items.map((item) => (
                  <Pressable
                    key={item.id}
                    disabled={item.disabled}
                    onPress={() => {
                      closeMenu();
                      props.onPressAction?.({ nativeEvent: { event: item.id } });
                    }}
                    className={
                      item.disabled
                        ? "flex-row items-center gap-3 px-4 py-3 opacity-45"
                        : "flex-row items-center gap-3 px-4 py-3 active:bg-subtle"
                    }
                  >
                    {item.icon ? (
                      <SymbolView
                        name={item.icon as AppSymbolName}
                        size={18}
                        tintColorClassName={item.destructive ? "accent-danger" : "accent-icon"}
                      />
                    ) : null}
                    <View className="min-w-0 flex-1">
                      <AppText
                        className={
                          item.destructive ? "text-base text-danger" : "text-base text-foreground"
                        }
                      >
                        {item.title}
                      </AppText>
                      {item.subtitle ? (
                        <AppText className="text-xs text-foreground-muted">{item.subtitle}</AppText>
                      ) : null}
                    </View>
                    {item.selected ? (
                      <SymbolView name="checkmark" size={16} tintColorClassName="accent-primary" />
                    ) : null}
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          </View>
        </OverlayPortal>
      ) : null}
    </>
  );
}
