import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizePreviewUrl, previewPdfAssetUrl } from "@t3tools/shared/preview";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as resolveNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { previewEnvironment, useThreadServerBrowserTabs } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { BrowserChrome, browserInk, RoundButton } from "./BrowserChrome.tsx";
import { BrowserTabMenu } from "./BrowserTabMenu.tsx";
import { browserTabTitle, browserTabUrl, latestBrowserTab } from "./browserTabs.ts";
import { openLocalPreview } from "./openLocalPreview.ts";
import {
  type PreviewPictureInPictureState,
  PreviewStream,
  type PreviewStreamRef,
} from "./PreviewStream.tsx";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";

const NO_PICTURE_IN_PICTURE: PreviewPictureInPictureState = { supported: false, active: false };

export interface BrowserPreviewInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tabId?: string | undefined;
  readonly onClose: () => void;
  readonly onMaximize: (tabId: string | null) => void;
}

/** apps/mobile's BrowserPreviewRouteScreen: watch and control the thread's server browser tabs. */
export function BrowserPreviewScreen(props?: {
  readonly inspector?: BrowserPreviewInspectorProps;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["ThreadBrowserPreview"];
  const inspector = props?.inspector;
  const environmentId = inspector?.environmentId ?? routeParams.environmentId;
  const threadId = inspector?.threadId ?? routeParams.threadId;
  const initialTabId = inspector !== undefined ? inspector.tabId : routeParams.tabId;
  const onClose = () => (inspector !== undefined ? inspector.onClose() : navigation.goBack());
  const m = useMessages();
  const theme = useTheme();
  const prepared = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const httpBaseUrl = prepared._tag === "Some" ? prepared.value.httpBaseUrl : null;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const [selectedTabId, setSelectedTabId] = useState(initialTabId ?? null);
  const [pictureInPicture, setPictureInPicture] = useState(NO_PICTURE_IN_PICTURE);
  const [streaming, setStreaming] = useState(false);
  const [controller, setController] = useState<
    "agent" | "you" | "another-viewer" | "unclaimed" | null
  >(null);
  const canControl = controller === "you";
  const canCloseTab = useAtomValue(previewEnvironment.close.permissionAtom(environmentId));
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
  // Closes the focused route through the navigator once the thread has no browser tabs left.
  useEffect(() => {
    if (focused && loaded && tabs.length === 0) {
      if (inspector !== undefined) inspector.onClose();
      else navigation.goBack();
    }
  }, [focused, loaded, tabs.length, navigation, inspector]);
  const onPictureInPicture = (state: PreviewPictureInPictureState, detail?: string) => {
    setPictureInPicture({ supported: state.supported, active: state.active });
    if (detail) alert(resolveNow(msg("Picture in picture is unavailable")), detail);
  };
  const selectTab = (next: string) => {
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setSelectedTabId(next);
    if (inspector === undefined) navigation.setParams({ tabId: next });
  };
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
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
    void runAtomCommand(
      appAtomRegistry,
      previewEnvironment.adjust,
      {
        environmentId,
        input: { threadId, tabId: targetTabId, colorScheme: appearance },
      },
      { reportFailure: false },
    ).then(finish, finish);
  });
  // Keeps embedded pages synchronized with the app's active light/dark theme.
  useEffect(() => {
    if (!tabId || !isEmbedded || !canDriveTheme) return;
    if (tabColorScheme === theme.appearance) return;
    if (inFlightThemeKey === `${tabId}:${theme.appearance}`) return;
    runThemeSync(tabId, theme.appearance);
  }, [canDriveTheme, inFlightThemeKey, isEmbedded, tabColorScheme, tabId, theme.appearance]);

  const live = (focused && foreground) || pictureInPicture.active;
  const ready = streaming && canControl;
  const command: PreviewStreamRef["command"] = (input) => streamRef.current?.command(input);
  const showPictureInPicture =
    pictureInPicture.supported && (pictureInPicture.active || pdfUri === null);
  const { ink, scheme } = browserInk(theme.sheet);

  if (isEmbedded && tab) {
    const embeddedUrl = browserTabUrl(tab);
    const closeEmbeddedTab = () => {
      void runAtomCommand(
        appAtomRegistry,
        previewEnvironment.close,
        { environmentId, input: { threadId, tabId: tab.tabId } },
        { reportFailure: false },
      ).then((result) => {
        if (result._tag === "Failure") {
          alert(resolveNow(msg("Could not close this browser tab")), "");
        }
      });
    };
    return (
      <View
        layout={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right }}
        style={{ background: theme.sheet }}
      >
        <View
          layout={{
            paddingTop: insets.top,
            height: insets.top + 52,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
          style={{ background: theme.sheet }}
        >
          <RoundButton icon="xmark" ink={ink} scheme={scheme} onPress={onClose} />
          {ready && tab.canGoBack ? (
            <RoundButton
              icon="chevron.left"
              ink={ink}
              scheme={scheme}
              onPress={() => command({ type: "history", delta: -1 })}
            />
          ) : null}
          <Text
            fontSize={15}
            fontWeight="semibold"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {browserTabTitle(tab, m)}
          </Text>
          {ready ? (
            <RoundButton
              icon="arrow.clockwise"
              ink={ink}
              scheme={scheme}
              onPress={() => command({ type: "reload" })}
            />
          ) : null}
          {inspector !== undefined ? (
            <RoundButton
              icon="arrow.up.left.and.arrow.down.right"
              ink={ink}
              scheme={scheme}
              onPress={() => inspector.onMaximize(tabId)}
            />
          ) : null}
          {tabs.length > 1 ? (
            <RoundButton icon="square.on.square" ink={ink} scheme={scheme}>
              <MenuOverlay
                accessibilityTitle={m(msg({ context: "browser tabs menu" })`Tabs`)}
                items={tabs.map((entry) => ({
                  id: entry.tabId,
                  title: browserTabTitle(entry, m),
                  subtitle: browserTabUrl(entry),
                  group: "",
                  on: entry.tabId === tabId,
                }))}
                onSelect={selectTab}
              />
            </RoundButton>
          ) : null}
          <RoundButton icon="ellipsis" ink={ink} scheme={scheme}>
            <MenuOverlay
              accessibilityTitle={m(msg("Page options"))}
              items={[
                ...(embeddedUrl
                  ? [
                      {
                        id: "open-external",
                        title: m(msg("Open in external browser")),
                        systemImage: "arrow.up.right",
                        group: "",
                        on: false,
                      },
                    ]
                  : []),
                ...(ready
                  ? [
                      {
                        id: "release",
                        title: m(msg("Release control")),
                        systemImage: "hand.raised",
                        group: "",
                        on: false,
                      },
                    ]
                  : []),
                {
                  id: "close",
                  title: m(msg("Close tab")),
                  systemImage: "xmark",
                  group: "",
                  on: false,
                  destructive: true,
                  disabled: !canCloseTab,
                },
              ]}
              onSelect={(actionId) => {
                if (actionId === "open-external" && embeddedUrl) {
                  openUrl(embeddedUrl);
                } else if (actionId === "release") {
                  command({ type: "releaseControl" });
                } else if (actionId === "close") {
                  closeEmbeddedTab();
                }
              }}
            />
          </RoundButton>
        </View>
        <View layout={{ flex: 1, paddingBottom: bottomInset }}>
          {live ? (
            <PreviewStream
              key={`stream:${tab.tabId}`}
              environmentId={environmentId}
              threadId={threadId}
              tabId={tab.tabId}
              pdfUri={pdfUri}
              ref={streamRef}
              interactive
              background={theme.sheet}
              onPictureInPicture={onPictureInPicture}
              onStreamingChange={setStreaming}
              onControl={(nextControl) => setController(nextControl?.controller ?? null)}
            />
          ) : (
            <View layout={{ flex: 1 }} />
          )}
        </View>
      </View>
    );
  }

  return (
    <BrowserChrome
      key={tab ? `address:${tab.tabId}` : "address"}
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
            alert(
              resolveNow(msg("Could not open this address")),
              resolveNow(msg("Enter an http or https URL.")),
            );
          else command({ type: "navigate", url });
        },
        trailing: (
          <>
            {inspector !== undefined ? (
              <RoundButton
                icon="arrow.up.left.and.arrow.down.right"
                ink={ink}
                scheme={scheme}
                onPress={() => inspector.onMaximize(tabId)}
              />
            ) : null}
            {showPictureInPicture ? (
              <RoundButton
                icon={pictureInPicture.active ? "pip.exit" : "pip.enter"}
                ink={ink}
                scheme={scheme}
                onPress={() => streamRef.current?.togglePictureInPicture()}
              />
            ) : null}
            {tabs.length > 1 ? (
              <RoundButton icon="square.on.square" ink={ink} scheme={scheme}>
                <MenuOverlay
                  accessibilityTitle={m(msg({ context: "browser tabs menu" })`Tabs`)}
                  items={tabs.map((entry) => ({
                    id: entry.tabId,
                    title: browserTabTitle(entry, m),
                    subtitle: browserTabUrl(entry),
                    group: "",
                    on: entry.tabId === tabId,
                  }))}
                  onSelect={selectTab}
                />
              </RoundButton>
            ) : null}
            {tab ? (
              <BrowserTabMenu
                environmentId={environmentId}
                tab={tab}
                streaming={streaming}
                ink={ink}
                scheme={scheme}
                onOpenOnDevice={(url) =>
                  openLocalPreview(navigation, { environmentId, threadId }, url)
                }
                {...(ready
                  ? {
                      onPaste: () => streamRef.current?.paste(),
                      onReleaseControl: () => command({ type: "releaseControl" }),
                    }
                  : {})}
              />
            ) : null}
          </>
        ),
      }}
    >
      {tab ? (
        live ? (
          <PreviewStream
            key={`stream:${tab.tabId}`}
            environmentId={environmentId}
            threadId={threadId}
            tabId={tab.tabId}
            pdfUri={pdfUri}
            ref={streamRef}
            interactive
            background={theme.sheet}
            onPictureInPicture={onPictureInPicture}
            onStreamingChange={setStreaming}
            onControl={(nextControl) => setController(nextControl?.controller ?? null)}
          />
        ) : (
          <View layout={{ flex: 1 }} />
        )
      ) : (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          {focused && foreground ? <ActivityIndicator /> : null}
        </View>
      )}
    </BrowserChrome>
  );
}

export function useOpenBrowserPreview(environmentId: EnvironmentId, threadId: ThreadId) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (tabId?: string) =>
    navigation.push("ThreadBrowserPreview", {
      environmentId,
      threadId,
      ...(tabId === undefined ? {} : { tabId }),
    });
}

function normalizedOrNull(value: string): string | null {
  try {
    return normalizePreviewUrl(value);
  } catch {
    return null;
  }
}
