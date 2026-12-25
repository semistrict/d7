import type { RekernelTailscale, RekernelTailscaleState } from "@t3tools/contracts/rekernel";
import { T, useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const NO_EXIT_NODE = "";

function useConnectionLabel({ enabled, connection, addresses, error }: RekernelTailscaleState) {
  const gt = useGT();
  if (!enabled) return gt`Connect the Linux in this browser to your own network.`;
  if (error !== null) return error;
  switch (connection) {
    case "running":
      return gt`Connected as ${{ address: addresses[0] ?? "" }}`;
    case "needs-login":
      return gt`Sign in to add this browser to your network.`;
    case "needs-machine-auth":
      return gt`Waiting for an admin of your network to approve this browser.`;
    case "logged-out":
      return gt`Signed out`;
    case "stopped":
      return gt`Disconnected`;
    default:
      return gt`Connecting…`;
  }
}

/** The tailnet of the Linux in this page. Its client starts with Linux, so most changes restart it. */
export function BrowserTailscaleSettings({ tailscale }: { readonly tailscale: RekernelTailscale }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const state = useSyncExternalStore(tailscale.subscribe, tailscale.getSnapshot);
  const connectionLabel = useConnectionLabel(state);
  const [draft, setDraft] = useState({
    tailscaleOnly: state.settings.tailscaleOnly,
    controlUrl: state.settings.controlUrl,
    controlPublicKey: state.settings.controlPublicKey,
    authKey: "",
  });
  const [restarting, setRestarting] = useState(false);

  const settings = {
    tailscaleOnly: draft.tailscaleOnly,
    controlUrl: draft.controlUrl.trim(),
    controlPublicKey: draft.controlPublicKey.trim(),
    authKey: draft.authKey.trim(),
  };
  const changed =
    settings.tailscaleOnly !== state.settings.tailscaleOnly ||
    settings.controlUrl !== state.settings.controlUrl ||
    settings.controlPublicKey !== state.settings.controlPublicKey ||
    settings.authKey !== "";
  const controlUrlValid = settings.controlUrl === "" || URL.canParse(settings.controlUrl);

  const connect = () => {
    setRestarting(true);
    void tailscale.connect(settings);
  };
  const disconnect = (signOut: boolean) => {
    setRestarting(true);
    void tailscale.disconnect({ signOut });
  };

  const exitNodeNames = new Set(state.exitNodes.map((node) => node.name));
  const savedExitNode = state.selectedExitNode;
  const exitNodes =
    savedExitNode === null || exitNodeNames.has(savedExitNode)
      ? state.exitNodes
      : [...state.exitNodes, { name: savedExitNode, online: false }];

  return (
    <SettingsSection
      {...searchableSetting("browser-tailscale")}
      description={gt`Connecting, disconnecting and applying changes restart Linux, which stops running agents and terminals.`}
    >
      <SettingsRow
        title={gt`Connection`}
        description={connectionLabel}
        control={
          restarting ? (
            <Button size="sm" variant="outline" disabled>
              <Spinner size="sm" />
              <T>Restarting…</T>
            </Button>
          ) : (
            <div className="flex flex-wrap justify-end gap-2">
              {state.enabled ? (
                <>
                  {state.settings.signedIn ? (
                    <Button size="sm" variant="ghost" onClick={() => disconnect(true)}>
                      <T>Sign out</T>
                    </Button>
                  ) : null}
                  <Button size="sm" variant="outline" onClick={() => disconnect(false)}>
                    <T>Disconnect</T>
                  </Button>
                </>
              ) : null}
              {state.signInUrl !== null ? (
                <Button
                  size="sm"
                  render={<a href={state.signInUrl} target="_blank" rel="noreferrer" />}
                >
                  <T>Sign in</T>
                </Button>
              ) : null}
              {!state.enabled || changed ? (
                <Button size="sm" disabled={!controlUrlValid} onClick={connect}>
                  {state.enabled ? gt`Apply and restart` : gt`Connect`}
                </Button>
              ) : null}
            </div>
          )
        }
      />
      {state.enabled ? (
        <SettingsRow
          title={gt`Exit node`}
          description={
            savedExitNode !== null && state.connection === "running" && !state.exitNodeUsable
              ? gt`This exit node is not available, so Linux has no internet access. Choose another one.`
              : gt`Send internet traffic from Linux through one of your devices.`
          }
          control={
            <Select
              value={savedExitNode ?? NO_EXIT_NODE}
              onValueChange={(name) =>
                tailscale.setExitNode(name === null || name === NO_EXIT_NODE ? null : name)
              }
            >
              <SelectTrigger aria-label={gt`Exit node`}>
                <SelectValue>{savedExitNode ?? gt`None`}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                <SelectItem value={NO_EXIT_NODE}>
                  <T>None</T>
                </SelectItem>
                {exitNodes.map((node) => (
                  <SelectItem key={node.name} value={node.name}>
                    {node.online ? node.name : gt`${{ device: node.name }} (offline)`}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
      <SettingsRow
        title={gt`Use only Tailscale`}
        description={gt`Never use this site's relay. Without an exit node, Linux can only reach your own network.`}
        control={
          <Switch
            aria-label={gt`Use only Tailscale`}
            checked={draft.tailscaleOnly}
            onCheckedChange={(tailscaleOnly) => setDraft({ ...draft, tailscaleOnly })}
          />
        }
      />
      {state.settings.signedIn ? null : (
        <SettingsRow
          title={gt`Auth key`}
          description={gt`Optional. Signs in without opening a browser page, and is deleted after use.`}
          control={
            <SecretInput
              aria-label={gt`Auth key`}
              placeholder="tskey-auth-…"
              value={draft.authKey}
              onChange={(event) => setDraft({ ...draft, authKey: event.target.value })}
            />
          }
        />
      )}
      <SettingsRow
        title={gt`Headscale server`}
        description={gt`Optional. The address of your own control server, and its public key if it does not publish one.`}
        status={
          controlUrlValid
            ? undefined
            : gt`Enter a full address, such as https://headscale.example.com.`
        }
        control={
          <div className="flex flex-col gap-2">
            <Input
              aria-label={gt`Headscale server`}
              dir="ltr"
              spellCheck={false}
              placeholder="https://…"
              value={draft.controlUrl}
              onChange={(event) => setDraft({ ...draft, controlUrl: event.target.value })}
            />
            <Input
              aria-label={gt`Headscale public key`}
              dir="ltr"
              spellCheck={false}
              placeholder="mkey:…"
              value={draft.controlPublicKey}
              onChange={(event) => setDraft({ ...draft, controlPublicKey: event.target.value })}
            />
          </div>
        }
      />
    </SettingsSection>
  );
}
