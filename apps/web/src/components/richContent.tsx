import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createContext, type ReactNode, use } from "react";

export interface RichTextProps {
  readonly text: string;
  /** For text inside a line or label. */
  readonly inline?: boolean | undefined;
  /** Strips links to plain text, for text inside something that is itself clickable. */
  readonly inert?: boolean | undefined;
  /** Keeps the spaces a line starts with, for a prompt shown as its author typed it. */
  readonly typed?: boolean | undefined;
  /** Shows machine text, such as an error or a path, exactly as written. Web addresses link. */
  readonly literal?: boolean | undefined;
  /** Overrides automatic selection citation inside a `CiteableProseRegion`. */
  readonly citeable?: boolean | undefined;
  /** Label shown on citations captured from this text block. */
  readonly quoteSourceLabel?: string | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly className?: string | undefined;
}

/** Draws `RichText`. The root provides it to code that `RichText` imports, which cannot import it. */
export const RichTextContext = createContext<((props: RichTextProps) => ReactNode) | null>(null);

/**
 * What a caller passed as text: a string renders as `RichText`, and an element draws itself. For
 * slots that take either, and for what the renderer itself draws or imports, such as toasts.
 */
export function RichContent({
  children,
  ...props
}: Omit<RichTextProps, "text"> & { readonly children: ReactNode }) {
  const renderRichText = use(RichTextContext);
  if (typeof children !== "string") return children;
  return renderRichText ? (
    renderRichText({ ...props, text: children })
  ) : (
    <span className={props.className}>{children}</span>
  );
}
