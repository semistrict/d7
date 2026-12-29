import type {
  WorkstreamTaskPriority,
  WorkstreamTaskPriorityFilter,
} from "@t3tools/client-runtime/workstreams";
import { T } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CircleDashedIcon,
  MinusIcon,
  OctagonAlertIcon,
} from "lucide-react";

import { Badge } from "../../ui/badge";

function taskPriorityBadgeVariant(priority: WorkstreamTaskPriority) {
  switch (priority) {
    case "urgent":
      return "error" as const;
    case "high":
      return "warning" as const;
    case "medium":
      return "info" as const;
    case "low":
      return "secondary" as const;
  }
}

export function TaskPriorityIcon({
  priority,
}: {
  readonly priority: WorkstreamTaskPriorityFilter;
}) {
  switch (priority) {
    case "urgent":
      return (
        <OctagonAlertIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-destructive-foreground"
        />
      );
    case "high":
      return (
        <ArrowUpIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning-foreground" />
      );
    case "medium":
      return <MinusIcon aria-hidden="true" className="size-3.5 shrink-0 text-info-foreground" />;
    case "low":
      return (
        <ArrowDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      );
    case "none":
      return (
        <CircleDashedIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      );
  }
}

export function TaskPriorityLabel({
  priority,
}: {
  readonly priority: WorkstreamTaskPriorityFilter;
}) {
  switch (priority) {
    case "urgent":
      return <T>Urgent</T>;
    case "high":
      return <T>High</T>;
    case "medium":
      return <T>Medium</T>;
    case "low":
      return <T>Low</T>;
    case "none":
      return <T>No priority</T>;
  }
}

export function TaskPriorityBadge({ priority }: { readonly priority: WorkstreamTaskPriority }) {
  return (
    <Badge variant={taskPriorityBadgeVariant(priority)} size="sm">
      {priority === "urgent" ? (
        <OctagonAlertIcon aria-hidden="true" />
      ) : priority === "high" ? (
        <ArrowUpIcon aria-hidden="true" />
      ) : priority === "medium" ? (
        <MinusIcon aria-hidden="true" />
      ) : (
        <ArrowDownIcon aria-hidden="true" />
      )}
      <TaskPriorityLabel priority={priority} />
    </Badge>
  );
}
