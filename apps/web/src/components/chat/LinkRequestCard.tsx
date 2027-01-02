import { linkRequestDisplay, type LinkRequestItem } from "@t3tools/client-runtime/link-request";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { useMessages } from "gt-react";
import { CheckIcon, MinusIcon, XIcon } from "lucide-react";

import { accessConfig } from "../auth/ConnectAgentSurface";
import { WorkLogRow } from "./WorkLog";

/** Historical link_request items rendered as compact read-only log rows. */
export function LinkRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = linkRequestDisplay(
    item,
    props.visibility,
    (access: AuthMcpClientAccess) => messages(accessConfig[access].label),
    messages,
  );
  const Icon =
    display.outcome === "linked" ? CheckIcon : display.outcome === "failed" ? XIcon : MinusIcon;
  return (
    <WorkLogRow
      data-v2-item-type={item.type}
      icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
      label={display.label}
    />
  );
}
