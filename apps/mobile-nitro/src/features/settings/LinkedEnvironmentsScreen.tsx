import { useAtomValue } from "@effect/atom-react";
import {
  linkedEnvironmentsUnavailable,
  peerLinkStatusText,
} from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { type CloudPeerAccess, DEFAULT_CLOUD_PEER_ACCESS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { useEffect, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { accessLabel } from "../thread/LinkRequestCard.tsx";
import { Note, SettingsPage, ValueRow } from "./controls.tsx";
import { ProblemRow } from "./ProblemRow.tsx";

const CLOUD_PEER_ACCESS_OPTIONS: ReadonlyArray<CloudPeerAccess> = [
  "full-access",
  "auto",
  "approval-required",
  "read-only",
  "off",
];

interface SectionProps {
  readonly environmentId: EnvironmentId;
}

/** Other machines on this environment's Dockyard 7 account, plus its inbound peer access level. */
export function LinkedEnvironmentsScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["LinkedEnvironments"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const unavailable = linkedEnvironmentsUnavailable(
    {
      saved: presentation !== null,
      connected: presentation?.connection.phase === "connected",
      canRead,
      config,
    },
    m,
  );
  if (presentation === null || unavailable !== null) {
    return (
      <SettingsPage>
        <Note>{unavailable ?? ""}</Note>
      </SettingsPage>
    );
  }
  return <LinkedEnvironments environmentId={environmentId} />;
}

const startOfMinute = (nowMs: number) => nowMs - (nowMs % 60_000);

function LinkedEnvironments({ environmentId }: SectionProps) {
  const m = useMessages();
  const listAtom = peerLinkEnvironment.list({ environmentId, input: {} });
  const result = useAtomValue(listAtom);
  const links = AsyncResult.getOrElse(result, () => null)?.links ?? null;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canEditAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const [savingAccess, setSavingAccess] = useState(false);
  const now = DateTime.makeUnsafe(useSecondClock(true, startOfMinute));
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const shown = focused && foreground;
  useEffect(() => {
    if (shown && !appAtomRegistry.get(listAtom).waiting) appAtomRegistry.refresh(listAtom);
  }, [shown, listAtom]);

  const currentAccess: CloudPeerAccess =
    config?.settings.cloudPeerAccess ?? DEFAULT_CLOUD_PEER_ACCESS;

  const accessOptionLabel = (access: CloudPeerAccess) =>
    access === "off" ? m(msg("Off")) : accessLabel(access, m);

  const changeAccess = async (next: CloudPeerAccess) => {
    if (next === currentAccess || savingAccess) return;
    setSavingAccess(true);
    const updated = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { cloudPeerAccess: next } } },
      { reportFailure: false },
    );
    setSavingAccess(false);
    if (updated._tag === "Failure" && !isAtomCommandInterrupted(updated)) {
      alert(
        mNow(msg("Could not update Dockyard 7 peer access")),
        atomCommandFailureMessage(updated, mNow),
      );
    }
  };

  return (
    <SettingsPage lazy>
      <GroupedSection
        separated
        footer={m(
          msg(
            "Machines signed into the same Dockyard 7 account connect automatically through D7 Cloud.",
          ),
        )}
      >
        <ValueRow
          label={m(msg("Access from other D7 machines"))}
          value={accessOptionLabel(currentAccess)}
          disabled={!canEditAccess || savingAccess}
          {...(canEditAccess
            ? {
                chevron: "menu" as const,
                menu: (
                  <MenuOverlay
                    accessibilityTitle={m(msg("Access from other D7 machines"))}
                    items={CLOUD_PEER_ACCESS_OPTIONS.map((option) => ({
                      id: option,
                      title: accessOptionLabel(option),
                      group: "",
                      on: option === currentAccess,
                    }))}
                    onSelect={(id) => void changeAccess(id as CloudPeerAccess)}
                  />
                ),
              }
            : {})}
        />
        {result._tag === "Failure" ? (
          <ProblemRow
            title={m(msg("Could not load linked environments"))}
            reason={atomCommandFailureMessage(result, m)}
          />
        ) : links === null ? (
          <GroupedRow title={m(msg("Loading linked environments…"))} disabled />
        ) : links.length === 0 ? (
          <GroupedRow
            icon="link"
            title={m(msg("No other Dockyard 7 environments"))}
            subtitle={m(
              msg(
                "Sign another machine into the same Dockyard 7 account and it connects automatically.",
              ),
            )}
            subtitleLines={2}
          />
        ) : (
          links.map((link) => <LinkRow key={link.environmentId} link={link} now={now} />)
        )}
      </GroupedSection>
    </SettingsPage>
  );
}

function LinkRow(props: { readonly link: PeerLinkSummary; readonly now: DateTime.Utc }) {
  const theme = useTheme();
  const m = useMessages();
  const { link } = props;
  const health = peerLinkHealth(link, props.now);
  const status = peerLinkStatusText(health, m);
  const healthy = health.kind === "reachable";
  return (
    <GroupedRow
      icon="link"
      title={link.label}
      subtitle={`${accessLabel(link.access, m)} · ${status}`}
      subtitleLines={1}
      {...(healthy ? {} : { subtitleColor: theme.danger })}
    />
  );
}
