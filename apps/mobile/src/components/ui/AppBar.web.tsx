import { NavigationContext, NavigationRouteContext } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { use, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, View, type TextInputInstance } from "react-native";

import { useAdaptiveWorkspaceLayout } from "../../features/layout/AdaptiveWorkspaceLayout";
import { InspectorCloseContext } from "../../features/layout/inspector-bar-store";
import { useSidebarToggle } from "../../features/layout/useSidebarToggle";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { AppText } from "./AppText";
import type { AppBarMenuItem, AppBarProps } from "./AppBar.types";
import { Button } from "./Button";
import { Menu } from "./Menu";
import { SearchField } from "./SearchField";
import { findAppBarMenuItem, menuActionsFromAppBarItems } from "./menuActionItems";

export const listSearchMode = "inline";

function selectMenuItem(items: ReadonlyArray<AppBarMenuItem>, id: string) {
  const action = findAppBarMenuItem(items, id);
  if (action && !action.disabled) action.onPress();
}

function HeaderIconButton(props: {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly onPress?: () => void;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly tintColor?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={props.onPress}
      className={
        props.disabled
          ? "size-9 items-center justify-center rounded-full opacity-40"
          : props.selected
            ? "size-9 items-center justify-center rounded-full bg-subtle"
            : "size-9 items-center justify-center rounded-full active:bg-subtle"
      }
    >
      <SymbolView
        name={props.icon}
        size={19}
        tintColor={props.tintColor}
        tintColorClassName={props.tintColor ? undefined : "accent-header-foreground"}
      />
    </Pressable>
  );
}

export function AppBar(props: AppBarProps) {
  const gt = useGT();
  const { layout } = useAdaptiveWorkspaceLayout();
  const sidebarToggle = useSidebarToggle();
  const closeInspector = use(InspectorCloseContext);
  const navigation = use(NavigationContext);
  const route = use(NavigationRouteContext);
  const [searchOpen, setSearchOpen] = useState(false);
  const localInputRef = useRef<TextInputInstance>(null);
  const search = props.search ?? undefined;
  const inputRef = search?.inputRef ?? localInputRef;
  const inlineSearch = search?.mode === "inline";
  const controlled = search?.active !== undefined;
  const searching =
    search !== undefined &&
    (inlineSearch || (controlled ? search.active === true : searchOpen || search.value.length > 0));

  const threadBelow = useSyncExternalStore(
    (onChange) => navigation?.addListener("state", onChange) ?? (() => {}),
    () => {
      const routes = navigation?.getState()?.routes;
      const index = routes?.findIndex((candidate) => candidate.key === route?.key) ?? -1;
      return route?.name === "Thread" && index > 0 && routes?.[index - 1]?.name === "Thread";
    },
  );

  const openSearch = () => {
    if (!controlled) setSearchOpen(true);
    search?.onOpen?.();
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const closeSearch = () => {
    if (!controlled) {
      search?.onChangeText("");
      setSearchOpen(false);
    }
    search?.onClose?.();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes toggleable web AppBar search on Escape
  useEffect(() => {
    if (!searching || inlineSearch || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeSearch();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searching, inlineSearch, closeSearch]);

  const listBeside = layout.usesSplitView && props.onBackToList !== undefined && !threadBelow;
  const backAction =
    props.onClose !== undefined
      ? undefined
      : (props.onBack ??
        (layout.usesSplitView ? props.backInSplitView?.onPress : props.onBackToList) ??
        (!listBeside && navigation?.canGoBack() ? () => navigation.goBack() : undefined));

  const searchLabel = search?.accessibilityLabel ?? search?.placeholder ?? gt`Search`;
  const actions = props.refresh
    ? [...(props.actions ?? []), { ...props.refresh, icon: "arrow.clockwise" as const }]
    : (props.actions ?? []);

  const options =
    props.embedded || props.sheet ? null : (
      <NativeStackScreenOptions
        options={{ headerShown: false, title: props.title }}
        optionsVersion={props.optionsVersion}
      />
    );

  const menusView = props.menus?.map((menu) => (
    <Menu
      key={menu.title}
      title={menu.status ?? menu.title}
      accessibilityLabel={menu.title}
      actions={menuActionsFromAppBarItems(menu.items)}
      onPressAction={({ nativeEvent }) => selectMenuItem(menu.items, nativeEvent.event)}
    >
      <View className="size-9 items-center justify-center rounded-full active:bg-subtle">
        <SymbolView name={menu.icon} size={19} tintColorClassName="accent-header-foreground" />
      </View>
    </Menu>
  ));

  const confirmButton = props.confirm ? (
    <Button
      label={props.confirm.label}
      tone="text"
      loading={props.confirm.loading}
      disabled={props.confirm.disabled}
      onPress={props.confirm.onPress}
    />
  ) : null;

  if (searching && search) {
    return (
      <>
        {options}
        <View
          className="flex-row items-center gap-2 border-b border-header-border bg-header px-3 py-2"
          style={{
            minHeight: 56,
            borderBottomWidth: props.hideBottomBorder ? 0 : undefined,
          }}
        >
          {inlineSearch ? (
            props.onClose ? (
              <HeaderIconButton
                accessibilityLabel={props.closeAccessibilityLabel ?? gt`Close`}
                icon="xmark"
                onPress={props.onClose}
              />
            ) : backAction ? (
              <HeaderIconButton
                accessibilityLabel={gt`Go back`}
                icon="arrow.left"
                onPress={backAction}
              />
            ) : null
          ) : (
            <HeaderIconButton
              accessibilityLabel={search.closeAccessibilityLabel ?? gt`Close search`}
              icon="arrow.left"
              onPress={closeSearch}
            />
          )}
          <SearchField
            inputRef={inputRef}
            autoFocus={!inlineSearch}
            accessibilityLabel={searchLabel}
            clearAccessibilityLabel={search.clearAccessibilityLabel ?? gt`Clear search`}
            placeholder={
              search.compactToolbar
                ? (search.compactPlaceholder ?? search.placeholder)
                : search.placeholder
            }
            value={search.value}
            onChangeText={search.onChangeText}
            onSubmit={search.onSubmit}
            onClear={search.onClear}
          />
          {menusView}
          {inlineSearch ? confirmButton : null}
        </View>
      </>
    );
  }

  return (
    <>
      {options}
      <View
        className="flex-row items-center gap-2 border-b border-header-border bg-header px-3 py-2"
        style={{
          minHeight: 56,
          borderBottomWidth: props.hideBottomBorder ? 0 : undefined,
        }}
      >
        <View className="flex-row items-center gap-1">
          {props.onClose ? (
            <HeaderIconButton
              accessibilityLabel={props.closeAccessibilityLabel ?? gt`Close`}
              icon="xmark"
              onPress={props.onClose}
            />
          ) : backAction && !listBeside ? (
            <HeaderIconButton
              accessibilityLabel={gt`Go back`}
              icon="arrow.left"
              onPress={backAction}
            />
          ) : null}
          {sidebarToggle && !props.sheet ? (
            <HeaderIconButton
              accessibilityLabel={sidebarToggle.accessibilityLabel}
              icon={sidebarToggle.icon}
              onPress={sidebarToggle.onPress}
            />
          ) : null}
          {props.leading}
        </View>

        <View className="min-w-0 flex-1 justify-center">
          {props.titleContent ? (
            props.titleContent
          ) : (
            <>
              <AppText
                className="text-base font-t3-semibold text-header-foreground"
                numberOfLines={1}
              >
                {props.title}
              </AppText>
              {props.subtitle ? (
                <AppText
                  className={
                    props.subtitleAccent
                      ? "text-xs text-primary-text"
                      : "text-xs text-foreground-muted"
                  }
                  numberOfLines={1}
                >
                  {props.subtitle}
                </AppText>
              ) : null}
            </>
          )}
        </View>

        <View className="flex-row items-center gap-1">
          {search && !inlineSearch ? (
            <HeaderIconButton
              accessibilityLabel={searchLabel}
              icon="magnifyingglass"
              onPress={openSearch}
            />
          ) : null}
          {actions.map((action) =>
            action.loading ? (
              <View
                key={action.accessibilityLabel}
                accessibilityLabel={action.accessibilityLabel}
                className="size-9 items-center justify-center"
              >
                <AppActivityIndicator
                  color={action.tintColor ? String(action.tintColor) : undefined}
                />
              </View>
            ) : (
              <HeaderIconButton
                key={action.accessibilityLabel}
                accessibilityLabel={action.accessibilityLabel}
                icon={action.icon}
                disabled={action.disabled}
                selected={action.selected}
                tintColor={action.tintColor ? String(action.tintColor) : undefined}
                onPress={action.onPress}
              />
            ),
          )}
          {menusView}
          {props.trailing}
          {confirmButton}
          {closeInspector ? (
            <HeaderIconButton
              accessibilityLabel={gt`Close inspector`}
              icon="xmark"
              onPress={closeInspector}
            />
          ) : null}
        </View>
      </View>
    </>
  );
}

export type {
  AppBarAction,
  AppBarConfirm,
  AppBarMenu,
  AppBarMenuItem,
  AppBarProps,
  AppBarSearch,
} from "./AppBar.types";
