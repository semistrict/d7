import { msg, useGT, useMessages } from "gt-react-native";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import { Pressable, View, type TextInputInstance } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { SearchField } from "../../../components/ui/SearchField";
import { Toolbar } from "../../../components/ui/Toolbar";
import { createNativeHeaderMenu } from "../../../components/ui/nativeHeaderMenu.ios";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { useThreadSearchHistory } from "../../home/useThreadSearchHistory";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { useOpenPullRequestReference } from "../../pull-requests/useOpenPullRequestReference";
import { useSettingsEnvironmentMenu } from "../../settings/components/SettingsEnvironmentFilterHeader";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "../AdaptiveWorkspaceLayout";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { useWorkspaceCompose } from "./useWorkspaceCompose";

const SEARCH_LABELS = {
  threads: msg("Search threads"),
  pullRequests: msg("Search pull requests"),
  issues: msg("Search issues"),
  settings: msg("Search settings"),
} as const;

function WorkspaceSearchHeader(props: {
  readonly inputRef: RefObject<TextInputInstance | null>;
  readonly searchLabel: string;
  readonly query: string;
  readonly onChangeText: (query: string) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  return (
    <View className="w-full flex-row items-center gap-2 pr-2" style={{ maxWidth: 420 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Close search`}
        onPress={props.onCancel}
        className="size-9 items-center justify-center rounded-full active:bg-subtle"
      >
        <SymbolView name="arrow.left" size={18} tintColorClassName="accent-foreground" />
      </Pressable>
      <SearchField
        inputRef={props.inputRef}
        autoFocus
        accessibilityLabel={props.searchLabel}
        clearAccessibilityLabel={gt`Clear search`}
        placeholder={props.searchLabel}
        value={props.query}
        onChangeText={props.onChangeText}
        onSubmit={props.onSubmit}
      />
    </View>
  );
}

export function WorkspaceToolbar(props: {
  readonly onNewTask: () => void;
  readonly sidebar?: boolean;
}) {
  const m = useMessages();
  const workspace = useWorkspaceTabs()!;
  const compose = useWorkspaceCompose();
  const { togglePrimarySidebar } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const openPullRequestReference = useOpenPullRequestReference();
  const settingsMenu = useSettingsEnvironmentMenu();
  const inputRef = useRef<TextInputInstance>(null);

  const selectedTab = workspace.settingsOpen ? "settings" : workspace.state.selectedTab;
  const tab = workspace.state.tabs[selectedTab];
  const searching = tab.searchMode !== "resting";
  const searchLabel = m(
    SEARCH_LABELS[selectedTab === "usage" || selectedTab === "workflows" ? "threads" : selectedTab],
  );

  const enterSearch = useCallback(() => {
    workspace.dispatch({
      type: "scroll",
      tab: selectedTab,
      offset: workspace.getScrollOffset(selectedTab),
    });
    workspace.dispatch({ type: "search", tab: selectedTab });
    if (props.sidebar && !panes.primarySidebarVisible) togglePrimarySidebar();
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [workspace, selectedTab, props.sidebar, panes.primarySidebarVisible, togglePrimarySidebar]);

  const searchHistory = useThreadSearchHistory(
    (query) => {
      enterSearch();
      workspace.dispatch({ type: "query", query, tab: "threads" });
    },
    () => {
      workspace.dispatch({ type: "query", query: "", tab: "threads" });
    },
  );

  const cancelSearch = useCallback(() => {
    if (selectedTab === "threads") searchHistory.remember(tab.query);
    workspace.cancelSearch(selectedTab);
  }, [selectedTab, searchHistory, tab.query, workspace]);

  useHardwareKeyboardCommand("focusSearch", () => {
    enterSearch();
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses workspace search on Escape key
  useEffect(() => {
    if (!searching || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancelSearch();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searching, cancelSearch]);

  const renderSearchTitle = () => (
    <WorkspaceSearchHeader
      inputRef={inputRef}
      searchLabel={searchLabel}
      query={tab.query}
      onChangeText={(query) => workspace.dispatch({ type: "query", query, tab: selectedTab })}
      onSubmit={() => {
        if (selectedTab === "threads") searchHistory.remember(tab.query);
        if (selectedTab === "pullRequests" && openPullRequestReference(tab.query)) {
          workspace.dispatch({ type: "query", query: "", tab: selectedTab });
        }
      }}
      onCancel={cancelSearch}
    />
  );

  if (searching) {
    return (
      <NativeStackScreenOptions
        optionsVersion={[selectedTab, tab.searchMode, tab.query]}
        options={{
          headerLeft: () => null,
          headerRight: () => null,
          headerTitle: renderSearchTitle,
        }}
      />
    );
  }

  return (
    <>
      {workspace.settingsOpen ? (
        <Toolbar placement="right">
          {createNativeHeaderMenu(settingsMenu)}
          <Toolbar.Button
            accessibilityLabel={searchLabel}
            icon="magnifyingglass"
            onPress={enterSearch}
          />
        </Toolbar>
      ) : (
        <Toolbar placement="right">
          {selectedTab === "threads" && searchHistory.menu
            ? createNativeHeaderMenu(searchHistory.menu)
            : null}
          {compose ? (
            <Toolbar.Button
              accessibilityLabel={compose.label}
              icon="square.and.pencil"
              onPress={compose.onPress}
            />
          ) : null}
          <Toolbar.Button
            accessibilityLabel={searchLabel}
            icon="magnifyingglass"
            onPress={enterSearch}
          />
        </Toolbar>
      )}
    </>
  );
}
