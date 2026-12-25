import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { RekernelBridge } from "@t3tools/contracts/rekernel";
import { T, useGT, useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import { useReconnectHostFolder } from "../../rekernel/hostFolders";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** Folders on this computer that the Linux in this page can use. */
export function HostFoldersSettings({ bridge }: { readonly bridge: RekernelBridge }) {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const reconnect = useReconnectHostFolder();
  const mounted = useSyncExternalStore(bridge.subscribeHostMounts, bridge.listHostMounts);
  const pending = useSyncExternalStore(bridge.subscribeHostMounts, bridge.listPendingHostMounts);
  const parentPath = useSyncExternalStore(bridge.subscribeHostMounts, bridge.getHostMountParent);

  const report = (title: string) => (error: unknown) =>
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, messages) ?? gt`An error occurred.`,
      }),
    );

  return (
    <SettingsSection
      {...searchableSetting("host-folders")}
      description={gt`Agents read and write the original files on this computer.`}
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          onClick={() => {
            bridge.mountHostFolder().catch(report(gt`Could not open the folder`));
          }}
        >
          <T>Add folder</T>
        </Button>
      }
    >
      <SettingsRow
        title={gt`Location in Linux`}
        description={gt`New folders appear inside this one.`}
        control={
          <DraftInput
            aria-label={gt`Location in Linux`}
            dir="ltr"
            spellCheck={false}
            value={parentPath}
            onCommit={(path) => {
              if (path.trim() !== "") bridge.setHostMountParent(path);
            }}
          />
        }
      />
      {mounted.map((folder) => (
        <SettingsRow
          key={folder.path}
          title={folder.name}
          description={<span dir="ltr">{folder.path}</span>}
          control={
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                bridge
                  .unmountHostFolder(folder.path)
                  .catch(report(gt`Could not unmount ${{ folder: folder.name }}`));
              }}
            >
              <T>Unmount</T>
            </Button>
          }
        />
      ))}
      {pending.map((folder) => (
        <SettingsRow
          key={folder.path}
          title={folder.name}
          description={<span dir="ltr">{folder.path}</span>}
          status={folder.error ?? gt`Disconnected until you allow access again.`}
          control={
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  bridge
                    .forgetHostFolder(folder.path)
                    .catch(report(gt`Could not forget ${{ folder: folder.name }}`));
                }}
              >
                <T>Forget</T>
              </Button>
              <Button size="sm" variant="outline" onClick={() => void reconnect(folder)}>
                <T>Reconnect</T>
              </Button>
            </div>
          }
        />
      ))}
    </SettingsSection>
  );
}
