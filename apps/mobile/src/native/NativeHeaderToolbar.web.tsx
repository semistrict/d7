import { useRoute } from "@react-navigation/native";
import type { MenuAction } from "@react-native-menu/menu";
import {
  Children,
  isValidElement,
  use,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { Image, Pressable, View, type ColorValue, type ImageSourcePropType } from "react-native";

import { AppText } from "../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../components/ui/AppSymbol";
import { Menu } from "../components/ui/Menu";
import { NativeStackScreenOptions, useScreenOptionsWriter } from "./StackHeader";
import { NativeWorkspaceTabActivityContext } from "./v5-workspace-context";

type ToolbarElementProps = Record<string, unknown> & { readonly children?: ReactNode };

function labelFromChildren(children: ReactNode): string {
  const parts: string[] = [];
  Children.forEach(children, (child) => {
    if (typeof child === "string" || typeof child === "number") {
      parts.push(String(child));
    } else if (isValidElement<{ children?: ReactNode }>(child)) {
      parts.push(labelFromChildren(child.props.children));
    }
  });
  return parts.join("");
}

function elementTypeName(element: ReactElement): string | undefined {
  const type = element.type;
  if (typeof type === "function") {
    return (type as { displayName?: string; name?: string }).displayName ?? type.name;
  }
  return undefined;
}

type WebToolbarItem =
  | {
      readonly type: "button";
      readonly key: string;
      readonly label: string;
      readonly accessibilityLabel?: string;
      readonly icon?: string | { readonly type: "image"; readonly source: ImageSourcePropType };
      readonly disabled: boolean;
      readonly tintColor?: ColorValue;
      readonly variant?: string;
      readonly handlerIndex: number;
    }
  | {
      readonly type: "menu";
      readonly key: string;
      readonly title: string;
      readonly accessibilityLabel?: string;
      readonly icon?: string | { readonly type: "image"; readonly source: ImageSourcePropType };
      readonly disabled: boolean;
      readonly tintColor?: ColorValue;
      readonly actions: readonly MenuAction[];
    }
  | {
      readonly type: "custom";
      readonly key: string;
      readonly element: ReactElement;
    };

function collectMenuActions(
  children: ReactNode,
  register: (handler: unknown) => string,
): MenuAction[] {
  const actions: MenuAction[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement<ToolbarElementProps>(child)) return;
    const typeName = elementTypeName(child);
    if (typeName === "NativeHeaderToolbarMenuAction") {
      const id = register(child.props.onPress);
      actions.push({
        id,
        title: labelFromChildren(child.props.children),
        subtitle: typeof child.props.subtitle === "string" ? child.props.subtitle : undefined,
        image: typeof child.props.icon === "string" ? child.props.icon : undefined,
        state: child.props.isOn === true ? "on" : undefined,
        attributes: {
          destructive: Boolean(child.props.destructive),
          disabled: Boolean(child.props.disabled),
        },
      });
    } else if (typeName === "NativeHeaderToolbarMenu") {
      actions.push({
        title: typeof child.props.title === "string" ? child.props.title : "",
        displayInline: Boolean(child.props.inline),
        subactions: collectMenuActions(child.props.children, register),
      });
    } else if (child.props.children) {
      actions.push(...collectMenuActions(child.props.children, register));
    }
  });
  return actions;
}

function renderIcon(
  icon: string | { readonly type: "image"; readonly source: ImageSourcePropType } | undefined,
  tintColor?: ColorValue,
) {
  if (!icon) return null;
  if (typeof icon === "string") {
    return (
      <SymbolView
        name={icon as AppSymbolName}
        size={19}
        tintColor={tintColor ? String(tintColor) : undefined}
        tintColorClassName={tintColor ? undefined : "accent-foreground"}
      />
    );
  }
  return (
    <Image
      source={icon.source}
      style={{ width: 19, height: 19, tintColor: tintColor ? String(tintColor) : undefined }}
      resizeMode="contain"
    />
  );
}

function NativeHeaderToolbarRoot(props: {
  readonly placement?: "left" | "right" | "bottom";
  readonly children?: ReactNode;
}) {
  const setOptions = useScreenOptionsWriter();
  const route = useRoute();
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const isTabActive = tabActivity?.isActive;
  const handlersRef = useRef<Map<string, () => void>>(new Map());

  const { items, handlers } = useMemo(() => {
    const nextHandlers = new Map<string, () => void>();
    let seq = 0;
    const register = (fn: unknown): string => {
      const id = `h-${seq++}`;
      nextHandlers.set(id, typeof fn === "function" ? (fn as () => void) : () => undefined);
      return id;
    };
    const collected: WebToolbarItem[] = [];
    Children.forEach(props.children, (child, index) => {
      if (!isValidElement<ToolbarElementProps>(child)) return;
      const typeName = elementTypeName(child);
      if (typeName === "NativeHeaderToolbarCustom" && isValidElement(child.props.children)) {
        collected.push({ type: "custom", key: `c-${index}`, element: child.props.children });
      } else if (typeName === "NativeHeaderToolbarButton") {
        const id = register(child.props.onPress);
        collected.push({
          type: "button",
          key: String(child.props.identifier ?? child.props.accessibilityLabel ?? `b-${index}`),
          label:
            typeof child.props.label === "string"
              ? child.props.label
              : String(child.props.accessibilityLabel ?? ""),
          accessibilityLabel:
            typeof child.props.accessibilityLabel === "string"
              ? child.props.accessibilityLabel
              : undefined,
          icon: child.props.icon as WebToolbarItem extends { icon?: infer I } ? I : never,
          disabled: Boolean(child.props.disabled),
          tintColor: child.props.tintColor as ColorValue | undefined,
          variant: typeof child.props.variant === "string" ? child.props.variant : undefined,
          handlerIndex: Number(id.slice(2)),
        });
      } else if (typeName === "NativeHeaderToolbarMenu") {
        collected.push({
          type: "menu",
          key: String(child.props.identifier ?? child.props.title ?? `m-${index}`),
          title: typeof child.props.title === "string" ? child.props.title : "",
          accessibilityLabel:
            typeof child.props.accessibilityLabel === "string"
              ? child.props.accessibilityLabel
              : undefined,
          icon: child.props.icon as WebToolbarItem extends { icon?: infer I } ? I : never,
          disabled: Boolean(child.props.disabled),
          tintColor: child.props.tintColor as ColorValue | undefined,
          actions: collectMenuActions(child.props.children, register),
        });
      }
    });
    return { items: collected, handlers: nextHandlers };
  }, [props.children]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed toolbar handlers to the ref header buttons invoke
  useLayoutEffect(() => {
    handlersRef.current = handlers;
    return () => {
      handlersRef.current = new Map();
    };
  }, [handlers]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears this placement's web header items from the navigator on unmount
  useLayoutEffect(() => {
    if (!setOptions || props.placement === "bottom") return;
    return () => {
      if (isTabActive && !isTabActive()) return;
      if (props.placement === "left") {
        setOptions({ headerLeft: undefined });
      } else if (props.placement === "right") {
        setOptions({ headerRight: undefined });
      }
    };
  }, [setOptions, props.placement, isTabActive]);

  if (props.placement === "bottom") {
    return null;
  }

  const renderGroup = () => (
    <View className="flex-row items-center gap-1.5 px-2">
      {items.map((item) => {
        if (item.type === "custom") {
          return <View key={item.key}>{item.element}</View>;
        }
        if (item.type === "menu") {
          return (
            <Menu
              key={item.key}
              title={item.title}
              accessibilityLabel={item.accessibilityLabel ?? item.title}
              actions={[...item.actions]}
              onPressAction={(event) => {
                handlersRef.current.get(event.nativeEvent.event)?.();
              }}
            >
              <View className="size-9 items-center justify-center rounded-full active:bg-subtle">
                {renderIcon(item.icon, item.tintColor) ?? (
                  <AppText className="text-sm font-t3-medium text-foreground">{item.title}</AppText>
                )}
              </View>
            </Menu>
          );
        }
        return (
          <Pressable
            key={item.key}
            accessibilityRole="button"
            accessibilityLabel={item.accessibilityLabel ?? item.label}
            disabled={item.disabled}
            onPress={() => handlersRef.current.get(`h-${item.handlerIndex}`)?.()}
            className={
              item.disabled
                ? "size-9 items-center justify-center rounded-full opacity-40"
                : item.variant === "prominent"
                  ? "size-9 items-center justify-center rounded-full bg-primary active:opacity-75"
                  : "size-9 items-center justify-center rounded-full active:bg-subtle"
            }
          >
            {renderIcon(item.icon, item.variant === "prominent" ? "#ffffff" : item.tintColor) ?? (
              <AppText className="text-sm font-t3-medium text-foreground">{item.label}</AppText>
            )}
          </Pressable>
        );
      })}
    </View>
  );

  return (
    <NativeStackScreenOptions
      optionsVersion={[items, route.params]}
      options={
        props.placement === "left"
          ? { headerLeft: items.length > 0 ? renderGroup : undefined }
          : { headerRight: items.length > 0 ? renderGroup : undefined }
      }
    />
  );
}

function NativeHeaderToolbarButton(_props: Record<string, unknown>) {
  return null;
}
NativeHeaderToolbarButton.displayName = "NativeHeaderToolbarButton";

function NativeHeaderToolbarMenu(_props: Record<string, unknown>) {
  return null;
}
NativeHeaderToolbarMenu.displayName = "NativeHeaderToolbarMenu";

function NativeHeaderToolbarMenuAction(_props: Record<string, unknown>) {
  return null;
}
NativeHeaderToolbarMenuAction.displayName = "NativeHeaderToolbarMenuAction";

function NativeHeaderToolbarCustom(_props: { readonly children: ReactElement }) {
  return null;
}
NativeHeaderToolbarCustom.displayName = "NativeHeaderToolbarCustom";

function NativeHeaderToolbarLabel(_props: { readonly children?: ReactNode }) {
  return null;
}
NativeHeaderToolbarLabel.displayName = "NativeHeaderToolbarLabel";

function NativeHeaderToolbarSpacer(_props: Record<string, unknown>) {
  return null;
}
NativeHeaderToolbarSpacer.displayName = "NativeHeaderToolbarSpacer";

function NativeHeaderToolbarSearchBarSlot() {
  return null;
}
NativeHeaderToolbarSearchBarSlot.displayName = "NativeHeaderToolbarSearchBarSlot";

export const NativeHeaderToolbar = Object.assign(NativeHeaderToolbarRoot, {
  Button: NativeHeaderToolbarButton,
  Custom: NativeHeaderToolbarCustom,
  Label: NativeHeaderToolbarLabel,
  Menu: Object.assign(NativeHeaderToolbarMenu, {
    Action: NativeHeaderToolbarMenuAction,
  }),
  MenuAction: NativeHeaderToolbarMenuAction,
  SearchBarSlot: NativeHeaderToolbarSearchBarSlot,
  Spacer: NativeHeaderToolbarSpacer,
});
