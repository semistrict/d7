import { resolveWorkstreamCoordinatorAvatarSeed } from "@t3tools/client-runtime/workstreams";

import { cn } from "~/lib/utils";
import { PersistentAgentAvatar } from "../../PersistentAgentAvatar";
import type { WorkstreamSummary } from "./multiplayerApi";
import { useWorkstreamById } from "./multiplayerLiveStore";

export type WorkstreamAvatarSubject = Pick<WorkstreamSummary, "id"> & {
  readonly coordinator?: WorkstreamSummary["coordinator"] | undefined;
};

function WorkstreamAvatarById({
  workstreamId,
  name,
  size,
  className,
}: {
  readonly workstreamId: string;
  readonly name?: string | undefined;
  readonly size: number;
  readonly className?: string | undefined;
}) {
  const workstream = useWorkstreamById(workstreamId);
  return (
    <PersistentAgentAvatar
      seed={resolveWorkstreamCoordinatorAvatarSeed(workstream ?? { id: workstreamId })}
      name={name}
      size={size}
      className={cn("opacity-100", className)}
    />
  );
}

export function WorkstreamAvatar({
  workstream,
  workstreamId,
  name,
  size = 16,
  className,
}: (
  | { readonly workstream: WorkstreamAvatarSubject; readonly workstreamId?: never }
  | { readonly workstreamId: string; readonly workstream?: never }
) & {
  readonly name?: string | undefined;
  readonly size?: number | undefined;
  readonly className?: string | undefined;
}) {
  if (workstream && workstream.coordinator !== undefined) {
    return (
      <PersistentAgentAvatar
        seed={resolveWorkstreamCoordinatorAvatarSeed(workstream)}
        name={name}
        size={size}
        className={cn("opacity-100", className)}
      />
    );
  }
  return (
    <WorkstreamAvatarById
      workstreamId={workstream ? workstream.id : workstreamId}
      name={name}
      size={size}
      className={className}
    />
  );
}
