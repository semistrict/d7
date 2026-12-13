import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import type { TextInputInstance } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import { useWorkspaceConnectionState } from "../../../state/workspace";
import { useThreadSearchHistory } from "../../home/useThreadSearchHistory";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { WorkspaceBrandTitle } from "./WorkspaceBrandTitle";
import {
  workspaceListFilterIcon,
  type WorkspaceListHeaderProps,
} from "./WorkspaceListHeader.types";

export function WorkspaceListHeader(props: WorkspaceListHeaderProps) {
  if (!props.sidebar) return null;
  return <SidebarWebHeader {...props} sidebar={props.sidebar} />;
}

function SidebarWebHeader(
  props: WorkspaceListHeaderProps & {
    readonly sidebar: NonNullable<WorkspaceListHeaderProps["sidebar"]>;
  },
) {
  const gt = useGT();
  const connectionState = useWorkspaceConnectionState();
  const { search, sidebar } = props;
  const searchInputRef = useRef<TextInputInstance>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searching = searchOpen || search.value.length > 0;
  const searchHistory = useThreadSearchHistory(
    (query) => {
      search.onChangeText(query);
      setSearchOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    },
    () => search.onChangeText(""),
  );

  const openSearch = () => {
    sidebar.onRequestVisibility();
    setSearchOpen(true);
    return true;
  };
  useHardwareKeyboardCommand("focusSearch", openSearch);

  const closeSearch = () => {
    searchHistory.remember(search.value);
    search.onChangeText("");
    setSearchOpen(false);
  };

  return (
    <AppBar
      title="T3 Code"
      titleContent={
        <WorkspaceBrandTitle
          accessibilityLabel={props.accessibilityLabel}
          onOpenEnvironments={props.onOpenEnvironments}
        />
      }
      search={{
        inputRef: searchInputRef,
        value: search.value,
        onChangeText: search.onChangeText,
        placeholder: search.placeholder,
        accessibilityLabel: search.accessibilityLabel,
        active: searching,
        onOpen: openSearch,
        onClose: closeSearch,
        onSubmit: () => searchHistory.remember(search.value),
        onClear: () => searchHistory.remember(search.value),
      }}
      actions={
        props.onOpenSettings
          ? [
              {
                accessibilityLabel: gt`Settings`,
                icon: "gearshape",
                onPress: props.onOpenSettings,
              },
            ]
          : undefined
      }
      menus={
        connectionState.hasConnections
          ? [
              {
                title: gt`Filter threads`,
                icon: workspaceListFilterIcon(props.filter.customized),
                items: [
                  ...props.filter.items,
                  ...(searchHistory.menu
                    ? [
                        {
                          id: "search-history",
                          title: searchHistory.menu.title,
                          items: searchHistory.menu.items,
                        },
                      ]
                    : []),
                ],
              },
            ]
          : undefined
      }
    />
  );
}
