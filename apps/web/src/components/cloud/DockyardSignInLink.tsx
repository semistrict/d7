import { AuthRelayWriteScope } from "@t3tools/contracts/auth";
import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import { LogInIcon } from "lucide-react";
import { useSyncExternalStore } from "react";
import { isDockyardCloud } from "~/cloud/publicConfig";
import { getDockyardSignedOutSnapshot, subscribeDockyardContext } from "~/lib/dockyardApi";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentCanConfigureRelay, useEnvironmentScope } from "~/state/session";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

/** Where the sign-in to Dockyard 7 is, for a router `Link` or `navigate`. */
export const DOCKYARD_SIGN_IN_TARGET = {
  to: "/settings/connections",
  hash: "d7-machines",
} as const;

/**
 * Whether to show what Dockyard 7 adds as a way to sign in to it: nobody is signed in, and this
 * client may do it. A guest on someone else's server may not.
 */
export function useDockyardSignInOffered(): boolean {
  const signedOut = useSyncExternalStore(
    subscribeDockyardContext,
    getDockyardSignedOutSnapshot,
    () => false,
  );
  const environmentId = usePrimaryEnvironmentId();
  const canConfigure = useEnvironmentCanConfigureRelay(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthRelayWriteScope);
  return signedOut && canConfigure && canWrite && !isDockyardCloud();
}

export function DockyardSignInSidebarItem({
  onSelect,
}: {
  readonly onSelect?: (() => void) | undefined;
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        render={<Link {...DOCKYARD_SIGN_IN_TARGET} onClick={onSelect} />}
      >
        <LogInIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">
          <T>Sign in to Dockyard 7</T>
        </span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
