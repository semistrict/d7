import { createFileRoute } from "@tanstack/react-router";
import { WorkstreamWorkspaceView } from "../components/cloud/workstreams/WorkstreamWorkspaceView";

function WorkstreamRouteComponent() {
  const { workstreamId } = Route.useParams();
  return <WorkstreamWorkspaceView workstreamId={workstreamId} />;
}

export const Route = createFileRoute("/_chat/workstreams/$workstreamId")({
  component: WorkstreamRouteComponent,
});
