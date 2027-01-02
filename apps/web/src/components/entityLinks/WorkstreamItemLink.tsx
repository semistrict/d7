import { Link } from "@tanstack/react-router";
import type { ComponentProps, MouseEvent, ReactNode } from "react";

import {
  useWorkstreamById,
  useWorkstreamItemById,
  useWorkstreamMergedInto,
} from "../cloud/multiplayer/multiplayerLiveStore";
import {
  WorkstreamChipHoverCard,
  WorkstreamItemHoverCard,
} from "../cloud/multiplayer/WorkstreamHoverCards";
import { ThreadHoverCardTrigger } from "../ThreadHoverCard";
import {
  composeEntityTrigger,
  type EntityLinkElement,
  type EntityPreviewOptions,
} from "./mergeEntityTrigger";

export interface WorkstreamItemLinkProps
  extends Omit<ComponentProps<"a">, "href" | "onClick">, EntityPreviewOptions {
  readonly itemId: string;
  readonly workstreamId?: string | undefined;
  readonly label?: string | null | undefined;
  readonly replace?: boolean | undefined;
  readonly render?: EntityLinkElement | undefined;
  readonly onClick?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  readonly children?: ReactNode;
}

export function WorkstreamItemLink({
  itemId,
  workstreamId,
  label,
  replace,
  preview = true,
  previewSide = "top",
  previewAlign = "center",
  previewSideOffset = 4,
  render,
  onClick,
  children,
  ...rest
}: WorkstreamItemLinkProps) {
  const resolved = useWorkstreamItemById(itemId);
  const rawWorkstreamId = resolved?.workstreamId ?? workstreamId ?? null;
  const mergedWorkstreamId = useWorkstreamMergedInto(rawWorkstreamId);
  const effectiveWorkstreamId = rawWorkstreamId ? (mergedWorkstreamId ?? rawWorkstreamId) : null;
  const fallbackWorkstream = useWorkstreamById(resolved === null ? effectiveWorkstreamId : null);

  const baseElement: EntityLinkElement = render ?? (
    <Link
      to="/workstreams/$workstreamId"
      params={{ workstreamId: effectiveWorkstreamId ?? "" }}
      search={{ item: itemId }}
      {...(replace ? { replace: true } : {})}
      draggable={false}
    />
  );
  const trigger = composeEntityTrigger(
    baseElement,
    onClick === undefined ? {} : { onClick },
    rest as Record<string, unknown>,
    children,
  );

  if (!preview) return trigger;

  const card = resolved ? (
    <WorkstreamItemHoverCard resolved={resolved} fallbackLabel={label} />
  ) : fallbackWorkstream ? (
    <WorkstreamChipHoverCard workstream={fallbackWorkstream} />
  ) : null;

  if (card === null) return trigger;

  return (
    <ThreadHoverCardTrigger
      side={previewSide}
      align={previewAlign}
      sideOffset={previewSideOffset}
      render={trigger}
      card={card}
    />
  );
}
