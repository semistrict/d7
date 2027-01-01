import { peerLinkStatusText } from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { type CloudPeerAccess, DEFAULT_CLOUD_PEER_ACCESS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { RefreshCwIcon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { flushSync } from "react-dom";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useSearchableSetting } from "./settingsSearch";

const LINKS_PER_PAGE = 100;

const CLOUD_PEER_ACCESS_OPTIONS: ReadonlyArray<CloudPeerAccess> = [
  "full-access",
  "auto",
  "approval-required",
  "read-only",
  "off",
];

function cloudPeerAccessLabel(
  access: CloudPeerAccess,
  gt: ReturnType<typeof useGT>,
  m: ReturnType<typeof useMessages>,
): string {
  if (access === "off") return gt`Off`;
  return m(accessConfig[access].label);
}

export function LinkedEnvironmentsSettings({
  environmentId,
  environmentLabel,
  isSearchTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly isSearchTarget: boolean;
}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const links = useEnvironmentQuery(peerLinkEnvironment.list({ environmentId, input: {} }), m);
  useLiveRefresh(
    () => {
      if (!links.isPending) links.refresh();
    },
    {
      key: `linked-environments:${environmentId}`,
      intervalMs: null,
      refreshOnShow: true,
    },
  );
  const [shown, setShown] = useState(LINKS_PER_PAGE);
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canEditAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const [savingAccess, setSavingAccess] = useState(false);
  const currentAccess: CloudPeerAccess = settings.cloudPeerAccess ?? DEFAULT_CLOUD_PEER_ACCESS;
  const search = searchableSetting("linked-environments");

  const handleAccessChange = async (next: CloudPeerAccess) => {
    if (next === currentAccess || savingAccess) return;
    setSavingAccess(true);
    try {
      await updateSettings({ cloudPeerAccess: next });
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update Dockyard 7 peer access`,
          description: error instanceof Error ? error.message : gt`Try again.`,
        }),
      );
    } finally {
      setSavingAccess(false);
    }
  };

  return (
    <SettingsSection
      {...(isSearchTarget ? { id: search.id } : {})}
      title={
        environmentLabel === null ? (
          search.title
        ) : (
          <>
            {search.title}
            {" · "}
            <span dir={textDirection(environmentLabel)}>{environmentLabel}</span>
          </>
        )
      }
      headerAction={
        <Button
          size="xs"
          variant="outline"
          disabled={links.isPending}
          onClick={() => links.refresh()}
        >
          <RefreshCwIcon className={cn("size-3", links.isPending && "animate-spin")} />
          <T>Refresh</T>
        </Button>
      }
    >
      <SettingsRow
        title={gt`Access from your other D7 machines`}
        description={gt`Machines signed into the same Dockyard 7 account connect automatically through D7 Cloud. Individual calls stay capped by the calling agent's mode.`}
      >
        <Select
          value={currentAccess}
          disabled={!canEditAccess || savingAccess}
          onValueChange={(value) => {
            if (value) void handleAccessChange(value as CloudPeerAccess);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Access from your other D7 machines`}>
            <SelectValue>{cloudPeerAccessLabel(currentAccess, gt, m)}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {CLOUD_PEER_ACCESS_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {cloudPeerAccessLabel(option, gt, m)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </SettingsRow>
      {links.error ? (
        <SettingsRow title={gt`Could not load linked environments`} description={links.error} />
      ) : !links.data ? (
        <SettingsRow title={gt`Loading linked environments…`} role="status" />
      ) : links.data.links.length === 0 ? (
        <SettingsRow
          title={gt`No other Dockyard 7 environments`}
          description={gt`Sign another machine into the same Dockyard 7 account and it appears here automatically. No pairing codes or Tailscale setup needed.`}
        />
      ) : (
        <>
          {links.data.links.slice(0, shown).map((link) => (
            <LinkedEnvironmentRow key={link.environmentId} link={link} />
          ))}
          {links.data.links.length > shown ? (
            <div className={cn(ITEM_ROW_CLASSNAME, "grid")}>
              <Button
                size="sm"
                variant="outline"
                onClick={(event) => {
                  const lastRow = event.currentTarget.parentElement?.previousElementSibling;
                  flushSync(() => setShown(shown + LINKS_PER_PAGE));
                  const firstNewRow = lastRow?.nextElementSibling;
                  if (firstNewRow instanceof HTMLElement) firstNewRow.focus();
                }}
              >
                {gt`${plural(
                  { count: links.data.links.length - shown },
                  {
                    one: part`Show more (${{ count: links.data.links.length - shown }} left)`,
                    other: part`Show more (${{ count: links.data.links.length - shown }} left)`,
                  },
                )}`}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}

function LinkedEnvironmentRow({ link }: { readonly link: PeerLinkSummary }) {
  const m = useMessages();
  const nowMinute = useNowMinute();
  const health = peerLinkHealth(link, DateTime.makeUnsafe(nowMinute));
  const status = peerLinkStatusText(health, m);
  return (
    <div className={ITEM_ROW_CLASSNAME} tabIndex={-1}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={status}
              dotClassName={
                health.kind === "reachable"
                  ? "bg-success"
                  : health.kind === "failing"
                    ? "bg-destructive"
                    : "bg-muted-foreground/30"
              }
              pingClassName={null}
            />
            <h3 className="text-sm font-medium text-foreground" dir={textDirection(link.label)}>
              {link.label}
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            {m(accessConfig[link.access].label)} · {status}
          </p>
        </div>
      </div>
    </div>
  );
}
