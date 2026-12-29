import { createFileRoute } from "@tanstack/react-router";
import { WorkstreamWorkspaceView } from "../components/cloud/multiplayer/WorkstreamWorkspaceView";

interface WorkstreamRouteSearch {
  readonly item?: string | undefined;
}

function WorkstreamRouteComponent() {
  const { workstreamId } = Route.useParams();
  const { item } = Route.useSearch();
  return <WorkstreamWorkspaceView workstreamId={workstreamId} focusedItemId={item} />;
}

export const Route = createFileRoute("/_chat/workstreams/$workstreamId")({
  validateSearch: (raw: Record<string, unknown>): WorkstreamRouteSearch => ({
    item: typeof raw.item === "string" && raw.item.trim() ? raw.item.trim() : undefined,
  }),
  component: WorkstreamRouteComponent,
});
