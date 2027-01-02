import { NO_WORKSTREAM_SCOPE_ID } from "@t3tools/client-runtime/workstreams";
import { useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleSlashIcon,
  LayersIcon,
} from "lucide-react";
import { type MouseEvent as ReactMouseEvent, type ReactNode, useId, useState } from "react";

import { textDirection } from "~/textDirection";
import type { WorkstreamSummary } from "../cloud/multiplayer/multiplayerApi";
import { WorkstreamAvatar } from "../cloud/multiplayer/WorkstreamAvatar";

function WorkstreamScopeRowIcon(props: {
  readonly isSelected: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

export function SidebarWorkstreamFilter(props: {
  readonly workstreams: readonly WorkstreamSummary[];
  readonly activeWorkstreamScope: WorkstreamSummary | null;
  readonly isNoWorkstreamScope: boolean;
  readonly onSelectWorkstreamScopeId: (
    workstreamId: string | null,
    event: ReactMouseEvent<HTMLButtonElement>,
  ) => void;
}) {
  const gt = useGT();
  const hasActiveFilter = props.isNoWorkstreamScope || props.activeWorkstreamScope !== null;
  const [expanded, setExpanded] = useState(hasActiveFilter);
  const panelId = useId();
  const label = props.isNoWorkstreamScope
    ? gt`No workstream`
    : props.activeWorkstreamScope !== null
      ? props.activeWorkstreamScope.title
      : gt`All workstreams`;

  return (
    <div
      className={
        expanded
          ? "flex min-h-0 flex-initial flex-col border-t border-border/70 p-1"
          : "shrink-0 border-t border-border/70 p-1"
      }
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((value) => !value)}
        className="flex min-h-8 w-full shrink-0 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-base outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-7 sm:text-sm"
      >
        {props.isNoWorkstreamScope ? (
          <CircleSlashIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        ) : props.activeWorkstreamScope !== null ? (
          <WorkstreamAvatar
            workstream={props.activeWorkstreamScope}
            size={16}
            className="size-4 shrink-0"
          />
        ) : (
          <LayersIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span
          dir={props.activeWorkstreamScope !== null ? textDirection(label) : "auto"}
          className="min-w-0 flex-1 truncate"
        >
          {label}
        </span>
        {expanded ? (
          <ChevronUpIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        )}
      </button>
      {expanded ? (
        <div
          id={panelId}
          role="listbox"
          aria-label={gt`Filter workstreams`}
          className="max-h-[min(14rem,calc(var(--available-height)-10rem))] min-h-0 flex-1 overflow-y-auto"
        >
          <button
            type="button"
            role="option"
            aria-selected={!hasActiveFilter}
            onClick={(event) => props.onSelectWorkstreamScopeId(null, event)}
            className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-base outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-7 sm:text-sm"
          >
            <WorkstreamScopeRowIcon isSelected={!hasActiveFilter}>
              <LayersIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            </WorkstreamScopeRowIcon>
            <span className="min-w-0 flex-1 truncate">{gt`All workstreams`}</span>
          </button>
          <button
            type="button"
            role="option"
            aria-selected={props.isNoWorkstreamScope}
            onClick={(event) =>
              props.onSelectWorkstreamScopeId(
                props.isNoWorkstreamScope ? null : NO_WORKSTREAM_SCOPE_ID,
                event,
              )
            }
            className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-base outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-7 sm:text-sm"
          >
            <WorkstreamScopeRowIcon isSelected={props.isNoWorkstreamScope}>
              <CircleSlashIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            </WorkstreamScopeRowIcon>
            <span className="min-w-0 flex-1 truncate">{gt`No workstream`}</span>
          </button>
          {props.workstreams.map((workstream) => {
            const isSelected = props.activeWorkstreamScope?.id === workstream.id;
            return (
              <button
                key={workstream.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={(event) =>
                  props.onSelectWorkstreamScopeId(isSelected ? null : workstream.id, event)
                }
                className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-base outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-7 sm:text-sm"
              >
                <WorkstreamScopeRowIcon isSelected={isSelected}>
                  <WorkstreamAvatar workstream={workstream} size={16} className="size-4" />
                </WorkstreamScopeRowIcon>
                <span dir={textDirection(workstream.title)} className="min-w-0 flex-1 truncate">
                  {workstream.title}
                </span>
                {workstream.teamSlug ? (
                  <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                    @{workstream.teamSlug}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
