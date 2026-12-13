import type { MenuAction } from "@react-native-menu/menu";
import { useGT } from "gt-react-native";
import { cloneElement, isValidElement, useEffect, useState, type ReactElement } from "react";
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
  const gt = useGT();
  const [open, setOpen] = useState(false);

  const openMenu = () => {
    setOpen(true);
    props.onOpenMenu?.();
  };

  const closeMenu = () => {
    setOpen(false);
    props.onCloseMenu?.();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses open web menu on Escape key
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, closeMenu]);

  const childDisabled =
    isValidElement(props.children) &&
    Boolean((props.children.props as { readonly disabled?: boolean }).disabled);

  const trigger =
    props.shouldOpenOnLongPress && isValidElement(props.children) ? (
      <View
        className={props.className}
        style={props.style}
        {...({
          onContextMenu: (event: { preventDefault(): void }) => {
            event.preventDefault();
            openMenu();
          },
        } as object)}
      >
        {cloneElement(
          props.children as ReactElement<{
            onLongPress?: () => void;
          }>,
          {
            onLongPress: openMenu,
          },
        )}
      </View>
    ) : (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel ?? props.title}
        disabled={childDisabled}
        onPress={openMenu}
        className={props.className}
        style={props.style}
      >
        {/* Prevent nested Pressable children from swallowing clicks meant to open this Menu. */}
        <View pointerEvents="none">{props.children}</View>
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
              accessibilityLabel={gt`Close menu`}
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
                    accessibilityRole="button"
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
