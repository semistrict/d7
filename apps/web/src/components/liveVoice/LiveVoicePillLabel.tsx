import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

export function LiveVoicePillLabel(props: {
  readonly label: ReactNode;
  readonly sublabel?: ReactNode;
  readonly visible?: boolean;
  readonly className?: string;
  readonly testId?: string;
  readonly live?: boolean;
}) {
  const visible = props.visible ?? true;
  return (
    <div
      data-testid={props.testId}
      aria-live={props.live ? "polite" : undefined}
      className={cn(
        "pointer-events-none flex flex-col items-center gap-0.5 whitespace-nowrap rounded-2xl border border-border/80 bg-popover/90 px-3 py-1.5 text-center text-popover-foreground shadow-lg backdrop-blur-md transition-opacity duration-150",
        props.className,
      )}
      style={{ opacity: visible ? 1 : 0 }}
    >
      <span className="text-2xs font-medium">{props.label}</span>
      {props.sublabel ? (
        <span className="text-3xs text-muted-foreground">{props.sublabel}</span>
      ) : null}
    </div>
  );
}
