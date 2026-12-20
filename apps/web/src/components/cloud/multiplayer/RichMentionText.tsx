import { part, plural, T, useGT, Var } from "gt-react";
import { UsersIcon } from "lucide-react";
import type { DockyardContext } from "~/lib/dockyardApi";
import { cn } from "~/lib/utils";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { splitTextWithMentions, type MentionTextSegment } from "./mentions";

function withSegmentOffsets(
  segments: ReadonlyArray<MentionTextSegment>,
): ReadonlyArray<{ readonly segment: MentionTextSegment; readonly start: number }> {
  const result: Array<{ readonly segment: MentionTextSegment; readonly start: number }> = [];
  let offset = 0;
  for (const segment of segments) {
    result.push({ segment, start: offset });
    offset += segment.kind === "text" ? segment.text.length : segment.raw.length;
  }
  return result;
}

export function RichMentionText({
  text,
  context: contextOverride,
}: {
  readonly text: string;
  readonly context?: DockyardContext | null;
}) {
  const gt = useGT();
  const liveContext = useDockyardContext();
  const context = contextOverride !== undefined ? contextOverride : liveContext;

  if (!text) return null;
  const segments = splitTextWithMentions(text, context);
  if (segments.length === 1 && segments[0]?.kind === "text") {
    return <>{text}</>;
  }

  const keyedSegments = withSegmentOffsets(segments);

  return (
    <>
      {keyedSegments.map(({ segment, start }) => {
        if (segment.kind === "text") {
          return <span key={`text:${start}`}>{segment.text}</span>;
        }
        if (segment.kind === "user") {
          const cleanName = segment.displayName.replace(/^@+/, "") || segment.handle;
          return (
            <SharedTooltipTrigger
              key={`user:${start}:${segment.userId}`}
              render={
                <span
                  data-mention-pill="true"
                  data-mention-kind="user"
                  data-mention-handle={segment.handle}
                  data-markdown-copy={segment.raw}
                  className={cn(
                    "inline-flex items-baseline rounded-sm px-1 py-0 font-medium",
                    segment.isSelf
                      ? "bg-primary/15 text-primary"
                      : "bg-info/12 text-info-foreground",
                  )}
                />
              }
              label={
                segment.isSelf ? (
                  <T>
                    <Var>{cleanName}</Var> (@<Var>{segment.handle}</Var>) · You
                  </T>
                ) : (
                  <T>
                    <Var>{cleanName}</Var> (@<Var>{segment.handle}</Var>)
                  </T>
                )
              }
            >
              @{cleanName}
            </SharedTooltipTrigger>
          );
        }
        return (
          <SharedTooltipTrigger
            key={`team:${start}:${segment.teamId}`}
            render={
              <span
                data-mention-pill="true"
                data-mention-kind="team"
                data-mention-handle={segment.handle}
                data-markdown-copy={segment.raw}
                className="inline-flex items-baseline gap-0.5 rounded-sm border border-border/60 bg-accent px-1 py-0 font-medium text-foreground"
              />
            }
            label={gt`${{ name: segment.name }} · ${plural(
              { count: segment.memberCount },
              {
                one: part`${{ count: segment.memberCount }} member`,
                other: part`${{ count: segment.memberCount }} members`,
              },
            )}`}
          >
            <UsersIcon aria-hidden="true" className="size-3 shrink-0 self-center opacity-75" />
            <span>@{segment.handle}</span>
          </SharedTooltipTrigger>
        );
      })}
    </>
  );
}
