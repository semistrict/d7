import { Link } from "@tanstack/react-router";
import type { ComponentProps, MouseEvent, ReactNode } from "react";

import {
  useWorkstreamById,
  useWorkstreamMergedInto,
} from "../cloud/multiplayer/multiplayerLiveStore";
import { WorkstreamChipHoverCard } from "../cloud/multiplayer/WorkstreamHoverCards";
import { ThreadHoverCardTrigger } from "../ThreadHoverCard";
import {
  composeEntityTrigger,
  type EntityLinkElement,
  type EntityPreviewOptions,
} from "./mergeEntityTrigger";

export interface WorkstreamLinkProps
  extends Omit<ComponentProps<"a">, "href" | "onClick">, EntityPreviewOptions {
  readonly workstreamId: string;
  readonly itemId?: string | undefined;
  readonly replace?: boolean | undefined;
  readonly render?: EntityLinkElement | undefined;
  readonly onClick?: ((event: MouseEvent<HTMLElement>) => void) | undefined;
  readonly children?: ReactNode;
}

export function WorkstreamLink({
  workstreamId,
  itemId,
  replace,
  preview = true,
  previewSide = "top",
  previewAlign = "center",
  previewSideOffset = 4,
  render,
  onClick,
  children,
  ...rest
}: WorkstreamLinkProps) {
  const mergedTargetId = useWorkstreamMergedInto(workstreamId);
  const resolvedId = mergedTargetId ?? workstreamId;
  const workstream = useWorkstreamById(resolvedId);

  const baseElement: EntityLinkElement = render ?? (
    <Link
      to="/workstreams/$workstreamId"
      params={{ workstreamId: resolvedId }}
      {...(itemId ? { search: { item: itemId } } : {})}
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

  if (!preview || !workstream) return trigger;

  return (
    <ThreadHoverCardTrigger
      side={previewSide}
      align={previewAlign}
      sideOffset={previewSideOffset}
      render={trigger}
      card={<WorkstreamChipHoverCard workstream={workstream} />}
    />
  );
}
