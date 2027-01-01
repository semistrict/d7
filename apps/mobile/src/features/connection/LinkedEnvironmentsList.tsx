import { useGT, useMessages } from "gt-react-native";
import { RegistryContext } from "@effect/atom-react";
import { offersLinkedEnvironments, peerLinkStatusText } from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { LegendList } from "@legendapp/list/react-native";
import { useFocusEffect } from "@react-navigation/native";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { type CloudPeerAccess, DEFAULT_CLOUD_PEER_ACCESS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { useCallback, useContext, useState } from "react";
import { AppState, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { useScreenScrollBottomInset } from "../../components/ui/ScreenScrollView";
import { useEnvironmentServerConfig } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { ProblemRow } from "../settings/components/ProblemRow";
import { SettingsSelectRow } from "../settings/components/SettingsSelectRow";
import { accessLabel, LINK_SYMBOL } from "../threads/LinkRequestCard";

const CLOUD_PEER_ACCESS_OPTIONS: ReadonlyArray<CloudPeerAccess> = [
  "full-access",
  "auto",
  "approval-required",
  "read-only",
  "off",
];

type ListItem =
  | { readonly kind: "access" | "loading" | "empty" }
  | { readonly kind: "problem"; readonly reason: string }
  | { readonly kind: "link"; readonly link: PeerLinkSummary };

/** Other machines on this environment's Dockyard 7 account, plus its inbound peer access level. */
export function LinkedEnvironmentsList(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const screenInset = useScreenScrollBottomInset();
  const config = useEnvironmentServerConfig(props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const canEditAccess = useEnvironmentScope(props.environmentId, AuthAccessWriteScope);
  const supported = canRead && offersLinkedEnvironments(config);
  const listAtom = supported
    ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} })
    : null;
  const links = useEnvironmentQuery(listAtom);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "update D7 peer access",
    reportFailure: false,
  });
  const [savingAccess, setSavingAccess] = useState(false);
  const registry = useContext(RegistryContext);
  useFocusEffect(
    useCallback(() => {
      if (listAtom === null) return;
      const askAgain = () => {
        if (!registry.get(listAtom).waiting) registry.refresh(listAtom);
      };
      askAgain();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") askAgain();
      });
      return () => subscription.remove();
    }, [listAtom, registry]),
  );
  const [nowMs, setNowMs] = useState(Date.now);
  const hasLinks = supported && (links.data?.links.length ?? 0) > 0;
  useFocusEffect(
    useCallback(() => {
      if (!hasLinks) return;
      const updateNow = () => setNowMs(Date.now());
      updateNow();
      const timer = setInterval(updateNow, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") updateNow();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, [hasLinks]),
  );
  if (!supported) return null;
  const now = DateTime.makeUnsafe(nowMs);
  const currentAccess: CloudPeerAccess =
    config?.settings.cloudPeerAccess ?? DEFAULT_CLOUD_PEER_ACCESS;

  const accessOptionLabel = (access: CloudPeerAccess) =>
    access === "off" ? gt`Off` : accessLabel(access, m);

  const changeAccess = async (next: CloudPeerAccess) => {
    if (next === currentAccess || savingAccess) return;
    setSavingAccess(true);
    const result = await updateSettings({
      environmentId: props.environmentId,
      input: { patch: { cloudPeerAccess: next } },
    });
    setSavingAccess(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not update Dockyard 7 peer access`,
        atomCommandFailureMessage(result, m),
      );
    }
  };

  const items: ReadonlyArray<ListItem> = [
    { kind: "access" },
    ...(links.error
      ? [{ kind: "problem", reason: links.error } as const]
      : links.data === null
        ? [{ kind: "loading" } as const]
        : links.data.links.length === 0
          ? [{ kind: "empty" } as const]
          : links.data.links.map((link) => ({ kind: "link", link }) as const)),
  ];

  const renderItem = ({ item, index }: { readonly item: ListItem; readonly index: number }) => (
    <View
      className="overflow-hidden border-continuous bg-grouped-card"
      style={{
        borderTopLeftRadius: index === 0 ? LIST_SECTION_RADIUS : 0,
        borderTopRightRadius: index === 0 ? LIST_SECTION_RADIUS : 0,
        borderBottomLeftRadius: index === items.length - 1 ? LIST_SECTION_RADIUS : 0,
        borderBottomRightRadius: index === items.length - 1 ? LIST_SECTION_RADIUS : 0,
      }}
    >
      {index > 0 ? (
        <View className="ml-4 bg-border-subtle" style={{ height: StyleSheet.hairlineWidth }} />
      ) : null}
      {row(item)}
    </View>
  );

  const row = (item: ListItem) => {
    switch (item.kind) {
      case "access":
        return (
          <SettingsSelectRow
            label={gt`Access from other D7 machines`}
            value={accessOptionLabel(currentAccess)}
            disabled={!canEditAccess || savingAccess}
            actions={CLOUD_PEER_ACCESS_OPTIONS.map((option) => ({
              id: option,
              title: accessOptionLabel(option),
              state: option === currentAccess ? "on" : "off",
            }))}
            onSelect={(id) => void changeAccess(id as CloudPeerAccess)}
          />
        );
      case "problem":
        return <ProblemRow title={gt`Could not load linked environments`} reason={item.reason} />;
      case "loading":
        return (
          <ListActionRow
            label={gt`Loading linked environments…`}
            loading
            onPress={() => undefined}
          />
        );
      case "empty":
        return (
          <ListRow
            icon={LINK_SYMBOL}
            label={gt`No other Dockyard 7 environments`}
            description={gt`Sign another machine into the same Dockyard 7 account and it connects automatically.`}
            disabled
            onPress={() => undefined}
          />
        );
      case "link": {
        const { link } = item;
        const health = peerLinkHealth(link, now);
        const status = peerLinkStatusText(health, m);
        const healthy = health.kind === "reachable";
        return (
          <ListRow
            icon={LINK_SYMBOL}
            label={link.label}
            oneLine
            disabled
            onPress={() => undefined}
            {...(healthy
              ? { description: `${accessLabel(link.access, m)} · ${status}` }
              : { problem: `${accessLabel(link.access, m)} · ${status}` })}
          />
        );
      }
    }
  };

  return (
    <LegendList
      renderScrollComponent={NativeScrollView}
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{
        paddingHorizontal: 20,
        paddingTop: 16,
        paddingBottom: Math.max(insets.bottom, 18) + 18 + screenInset,
      }}
      data={items}
      extraData={{ nowMs, currentAccess, savingAccess, count: items.length }}
      estimatedItemSize={66}
      recycleItems
      keyExtractor={(item) => (item.kind === "link" ? item.link.environmentId : item.kind)}
      renderItem={renderItem}
      ListFooterComponent={
        <Text textRole="footnote" className="px-4 pt-2 text-foreground-muted">
          {gt`Machines signed into the same Dockyard 7 account connect automatically through D7 Cloud.`}
        </Text>
      }
    />
  );
}
