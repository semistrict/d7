import { msg, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText } from "../../../components/ui/AppText";
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";
import {
  NAVIGATION_TAB_LABELS,
  selectedNavigationTab,
  visibleNavigationTabs,
  type NavigationTab,
} from "./navigation-tab-order";
import { useHiddenNavigationTabs, useNavigationTabOrder } from "./navigation-tabs";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";

type DockTab = NavigationTab | "settings";

const TAB_LABELS = {
  ...NAVIGATION_TAB_LABELS,
  threads: msg({ context: "navigation tab, list of chat threads" })`Threads`,
  settings: msg("Settings"),
} as const;

const TAB_ICONS: Readonly<Record<DockTab, AppSymbolName>> = {
  threads: "bubble.left.and.bubble.right",
  pullRequests: PullRequestGlyph.pullRequest,
  issues: "exclamationmark.circle",
  usage: "chart.bar.xaxis",
  workflows: "flowchart",
  settings: "gearshape",
};

export function WorkspaceTabDock(_props: { readonly placement: "column" | "window" }) {
  const m = useMessages();
  const workspace = useWorkspaceTabs()!;
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const selectTab = useSelectWorkspaceTab();
  const tabs: ReadonlyArray<DockTab> = [...visibleNavigationTabs(order, hidden, 4), "settings"];
  const activeTab = selectedNavigationTab(
    order,
    workspace.state.selectedTab,
    workspace.settingsOpen,
    hidden,
    4,
  );

  return (
    <View
      accessibilityRole="tablist"
      className="flex-row items-center justify-around border-t border-border bg-header px-1 py-1.5"
      style={{ paddingBottom: "max(6px, env(safe-area-inset-bottom))" as unknown as number }}
    >
      {tabs.map((tab) => {
        const selected = activeTab === tab;
        const label = m(TAB_LABELS[tab]);
        return (
          <Pressable
            key={tab}
            accessibilityRole="tab"
            accessibilityLabel={label}
            accessibilityState={{ selected }}
            onPress={() => selectTab(tab)}
            className={
              selected
                ? "flex-1 items-center justify-center gap-0.5 rounded-xl bg-subtle py-1.5"
                : "flex-1 items-center justify-center gap-0.5 rounded-xl py-1.5 active:bg-subtle/60"
            }
          >
            <SymbolView
              name={TAB_ICONS[tab]}
              size={19}
              tintColorClassName={selected ? "accent-primary" : "accent-foreground-muted"}
            />
            <AppText
              className={
                selected
                  ? "text-[11px] font-t3-semibold text-primary-text"
                  : "text-[11px] font-t3-medium text-foreground-muted"
              }
              numberOfLines={1}
            >
              {label}
            </AppText>
          </Pressable>
        );
      })}
    </View>
  );
}
