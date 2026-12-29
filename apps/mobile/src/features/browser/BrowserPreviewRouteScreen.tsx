import { useAtomValue } from "@effect/atom-react";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizePreviewUrl, previewPdfAssetUrl } from "@t3tools/shared/preview";
import * as Option from "effect/Option";
import { useGT, useMessages, msg } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";

import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { useContentTopInset } from "../../components/ui/useBarInset";

import { useAppForeground } from "../../lib/appState";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";

import { previewEnvironment, useThreadServerBrowserTabs } from "../../state/preview";
import { usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { BrowserChrome } from "./BrowserBar";
import { BrowserTabMenu } from "./BrowserTabMenu";
import { browserTabTitle, browserTabUrl, latestBrowserTab } from "./browserTabs";
import {
  PreviewStreamWebView,
  type PreviewPictureInPictureState,
  type PreviewStreamRef,
} from "./PreviewStreamWebView";

const NO_PICTURE_IN_PICTURE: PreviewPictureInPictureState = { supported: false, active: false };

type BrowserPreviewRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly tabId?: string;
}>;

export function BrowserPreviewRouteScreen({ route }: BrowserPreviewRouteScreenProps) {
  const navigation = useNavigation();
  const onClose = () => navigation.goBack();
  const { environmentId, threadId } = route.params;
  if (!environmentId?.trim() || !threadId?.trim()) {
    return <BrowserUnavailableScreen onClose={onClose} />;
  }
  return (
    <BrowserPreviewScreen
      environmentId={EnvironmentId.make(environmentId)}
      threadId={ThreadId.make(threadId)}
      initialTabId={route.params.tabId ?? null}
      onClose={onClose}
    />
  );
}

function BrowserUnavailableScreen({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  return (
    <View
      className="flex-1 bg-sheet"
      style={{ paddingTop: contentTopInset, paddingBottom: insets.bottom }}
    >
      <SheetHeader
        title={gt({ context: "screen title" })`Browser`}
        onClose={onClose}
        accessibilityLabel={gt`Close browser`}
      />
    </View>
  );
}

function BrowserPreviewScreen({
  environmentId,
  threadId,
  initialTabId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly initialTabId: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const { themeAppearance, themeVariables } = useAppearancePreferences();
  const adjustPreview = useAtomCommand(previewEnvironment.adjust, { reportFailure: false });
  const closePreview = useAtomCommand(previewEnvironment.close, "browser tab close");
  const canCloseTab = useAtomValue(previewEnvironment.close.permissionAtom(environmentId));
  const prepared = usePreparedConnection(environmentId);
  const httpBaseUrl = Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const [selectedTabId, setSelectedTabId] = useState(initialTabId);
  const [pictureInPicture, setPictureInPicture] = useState(NO_PICTURE_IN_PICTURE);
  const [streaming, setStreaming] = useState(false);
  const [controller, setController] = useState<
    "agent" | "you" | "another-viewer" | "unclaimed" | null
  >(null);
  const canControl = controller === "you";
  const streamRef = useRef<PreviewStreamRef>(null);
  const { tabs, loaded } = useThreadServerBrowserTabs({ environmentId, threadId, enabled: true });
  const tab = tabs.find((entry) => entry.tabId === selectedTabId) ?? latestBrowserTab(tabs);
  const pdfUri =
    tab?.navStatus._tag === "Success" ? previewPdfAssetUrl(tab.navStatus.url, httpBaseUrl) : null;
  const tabId = tab?.tabId ?? null;
  if (tabId !== null && tabId !== selectedTabId) {
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setSelectedTabId(tabId);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the focused route through the navigator once the thread has no browser tabs left
  useEffect(() => {
    if (focused && loaded && tabs.length === 0) onClose();
  }, [focused, loaded, tabs.length, onClose]);
  const onPictureInPicture = (state: PreviewPictureInPictureState, detail?: string) => {
    setPictureInPicture({ supported: state.supported, active: state.active });
    if (detail) Dialog.alert(resolveMessage(msg("Picture in picture is unavailable")), detail);
  };
  const selectTab = (next: string) => {
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setSelectedTabId(next);
  };
  const isEmbedded = tab?.presentation === "embedded";
  const canDriveTheme = controller === "you" || controller === "unclaimed";
  const tabColorScheme = tab?.colorScheme ?? "system";
  const inFlightThemeRef = useRef<string | null>(null);
  const [inFlightThemeKey, setInFlightThemeKey] = useState<string | null>(null);
  const runThemeSync = useEffectEvent((targetTabId: string, appearance: "dark" | "light") => {
    const syncKey = `${targetTabId}:${appearance}`;
    if (inFlightThemeRef.current === syncKey) return;
    inFlightThemeRef.current = syncKey;
    setInFlightThemeKey(syncKey);
    const finish = () => {
      if (inFlightThemeRef.current === syncKey) {
        inFlightThemeRef.current = null;
      }
      setInFlightThemeKey((current) => (current === syncKey ? null : current));
    };
    void adjustPreview({
      environmentId,
      input: { threadId, tabId: targetTabId, colorScheme: appearance },
    }).then(finish, finish);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps embedded pages synchronized with the app's light/dark theme
  useEffect(() => {
    if (!tabId || !isEmbedded || !canDriveTheme) return;
    if (tabColorScheme === themeAppearance) return;
    if (inFlightThemeKey === `${tabId}:${themeAppearance}`) return;
    runThemeSync(tabId, themeAppearance);
  }, [canDriveTheme, inFlightThemeKey, isEmbedded, tabColorScheme, tabId, themeAppearance]);

  const live = (focused && foreground) || pictureInPicture.active;

  const ready = streaming && canControl;
  const command: PreviewStreamRef["command"] = (input) => streamRef.current?.command(input);
  const showPictureInPicture =
    // Android WebView cannot play video in picture in picture.
    Platform.OS === "ios" &&
    pictureInPicture.supported &&
    (pictureInPicture.active || pdfUri === null);

  if (isEmbedded && tab) {
    const embeddedUrl = browserTabUrl(tab);
    const closeEmbeddedTab = () => {
      void closePreview({
        environmentId,
        input: { threadId, tabId: tab.tabId },
      }).then((result) => {
        if (result._tag === "Failure") {
          Dialog.alert(resolveMessage(msg("Could not close this browser tab")));
        }
      });
    };
    return (
      <SafeAreaView
        edges={["top", "left", "right"]}
        style={{ flex: 1, backgroundColor: themeVariables["--color-sheet-solid"] }}
      >
        <SheetHeader
          presentation="inline"
          title={browserTabTitle(tab, resolveMessage)}
          onClose={onClose}
          accessibilityLabel={gt`Close`}
          actions={[
            ...(ready && tab.canGoBack
              ? [
                  {
                    icon: "chevron.left" as const,
                    accessibilityLabel: gt`Back`,
                    onPress: () => command({ type: "history", delta: -1 }),
                  },
                ]
              : []),
            {
              icon: "arrow.clockwise" as const,
              accessibilityLabel: gt`Reload page`,
              disabled: !ready,
              onPress: () => command({ type: "reload" }),
            },
          ]}
          trailing={
            <View className="flex-row items-center gap-2">
              {tabs.length > 1 ? (
                <Menu
                  accessible
                  accessibilityLabel={gt({ context: "browser tabs menu" })`Tabs`}
                  accessibilityRole="button"
                  actions={tabs.map((entry) => ({
                    id: entry.tabId,
                    title: browserTabTitle(entry, resolveMessage),
                    subtitle: browserTabUrl(entry),
                    state: entry.tabId === tabId ? "on" : "off",
                  }))}
                  onPressAction={({ nativeEvent }) => selectTab(nativeEvent.event)}
                >
                  <ControlPill
                    icon="square.on.square"
                    accessibilityLabel={gt({ context: "browser tabs menu" })`Tabs`}
                  />
                </Menu>
              ) : null}
              <Menu
                accessible
                accessibilityLabel={gt`Page options`}
                accessibilityRole="button"
                actions={[
                  ...(embeddedUrl
                    ? [
                        {
                          id: "open-external",
                          title: gt`Open in external browser`,
                          image: "arrow.up.right",
                        },
                      ]
                    : []),
                  ...(ready
                    ? [
                        {
                          id: "release",
                          title: gt`Release control`,
                          image: "hand.raised",
                        },
                      ]
                    : []),
                  {
                    id: "close",
                    title: gt`Close tab`,
                    image: "xmark",
                    attributes: { destructive: true, disabled: !canCloseTab },
                  },
                ]}
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === "open-external" && embeddedUrl) {
                    void tryOpenExternalUrl(embeddedUrl);
                  } else if (nativeEvent.event === "release") {
                    command({ type: "releaseControl" });
                  } else if (nativeEvent.event === "close") {
                    closeEmbeddedTab();
                  }
                }}
              >
                <ControlPill icon="ellipsis" accessibilityLabel={gt`Page options`} />
              </Menu>
            </View>
          }
        />
        <View className="flex-1">
          {live ? (
            <PreviewStreamWebView
              key={`stream:${tab.tabId}`}
              environmentId={environmentId}
              threadId={threadId}
              tabId={tab.tabId}
              pdfUri={pdfUri}
              ref={streamRef}
              interactive
              background={themeVariables["--color-sheet-solid"]}
              onPictureInPicture={onPictureInPicture}
              onStreamingChange={setStreaming}
              onControl={(nextControl) => setController(nextControl?.controller ?? null)}
            />
          ) : (
            <View className="flex-1" />
          )}
        </View>
      </SafeAreaView>
    );
  }

  return (
    // The route spans the Duo's rail, so the screen insets its own sides.
    <SafeAreaView
      edges={["left", "right"]}
      style={{ flex: 1, backgroundColor: themeVariables["--color-sheet-solid"] }}
    >
      <BrowserChrome
        key={tab ? `address:${tab.tabId}` : "address"}
        scrollsUnderBar={false}
        bar={{
          url: tab ? browserTabUrl(tab) : "",
          editable: ready,
          canGoBack: ready && (tab?.canGoBack ?? false),
          onClose,
          onBack: () => command({ type: "history", delta: -1 }),
          onReload: () => command({ type: "reload" }),
          onSubmit: (value) => {
            const url = normalizedOrNull(value);
            if (url === null)
              Dialog.alert(
                resolveMessage(msg("Could not open this address")),
                resolveMessage(msg("Enter an http or https URL.")),
              );
            else command({ type: "navigate", url });
          },
          trailing: (
            <>
              {showPictureInPicture ? (
                <ControlPill
                  icon={{
                    ios: pictureInPicture.active ? "pip.exit" : "pip.enter",
                    android: "visibility",
                  }}
                  accessibilityLabel={
                    pictureInPicture.active ? gt`Exit picture in picture` : gt`Picture in picture`
                  }
                  onPress={() => streamRef.current?.togglePictureInPicture()}
                />
              ) : null}
              {tabs.length > 1 ? (
                <Menu
                  accessible
                  accessibilityLabel={gt({ context: "browser tabs menu" })`Tabs`}
                  accessibilityRole="button"
                  actions={tabs.map((entry) => ({
                    id: entry.tabId,
                    title: browserTabTitle(entry, resolveMessage),
                    subtitle: browserTabUrl(entry),
                    state: entry.tabId === tabId ? "on" : "off",
                  }))}
                  onPressAction={({ nativeEvent }) => selectTab(nativeEvent.event)}
                >
                  <ControlPill
                    icon="square.on.square"
                    accessibilityLabel={gt({ context: "browser tabs menu" })`Tabs`}
                  />
                </Menu>
              ) : null}
              {tab ? (
                <BrowserTabMenu
                  environmentId={environmentId}
                  tab={tab}
                  streaming={streaming}
                  onPaste={ready ? () => streamRef.current?.paste() : undefined}
                  onReleaseControl={ready ? () => command({ type: "releaseControl" }) : undefined}
                />
              ) : null}
            </>
          ),
        }}
      >
        {({ onScrollDirection }) =>
          tab ? (
            live ? (
              <PreviewStreamWebView
                key={`stream:${tab.tabId}`}
                environmentId={environmentId}
                threadId={threadId}
                tabId={tab.tabId}
                pdfUri={pdfUri}
                ref={streamRef}
                interactive
                background={themeVariables["--color-sheet-solid"]}
                onPictureInPicture={onPictureInPicture}
                onStreamingChange={setStreaming}
                onScrollDirection={onScrollDirection}
                onControl={(nextControl) => setController(nextControl?.controller ?? null)}
              />
            ) : (
              <View className="flex-1" />
            )
          ) : (
            <View className="flex-1 items-center justify-center">
              {focused && foreground ? (
                <AppActivityIndicator color={themeVariables["--color-icon"]} />
              ) : null}
            </View>
          )
        }
      </BrowserChrome>
    </SafeAreaView>
  );
}

function normalizedOrNull(value: string): string | null {
  try {
    return normalizePreviewUrl(value);
  } catch {
    return null;
  }
}
