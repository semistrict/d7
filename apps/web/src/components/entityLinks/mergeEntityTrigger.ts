import { mergeProps } from "@base-ui/react/merge-props";
import { cloneElement, type ReactElement, type ReactNode } from "react";

export type EntityLinkElement = ReactElement;

export interface EntityPreviewOptions {
  /** Whether to show the entity's hover preview card. Defaults to `true`. */
  readonly preview?: boolean | undefined;
  readonly previewSide?: "top" | "bottom" | "left" | "right" | undefined;
  readonly previewAlign?: "start" | "center" | "end" | undefined;
  readonly previewSideOffset?: number | undefined;
}

export function renderHasOwnClick(render: EntityLinkElement | undefined): boolean {
  if (render === undefined) return false;
  return typeof (render.props as { readonly onClick?: unknown }).onClick === "function";
}

/**
 * Merges entity behavior props (preload, navigation, click handlers) and caller props into a
 * base or `render`-supplied trigger element while preserving existing handlers and children.
 */
export function composeEntityTrigger(
  baseElement: EntityLinkElement,
  behaviorProps: Record<string, unknown>,
  restProps: Record<string, unknown>,
  children?: ReactNode,
): EntityLinkElement {
  const mergedProps = mergeProps(
    baseElement.props as Record<string, unknown>,
    behaviorProps,
    restProps,
  );
  return (
    children === undefined
      ? cloneElement(baseElement as ReactElement<Record<string, unknown>>, mergedProps)
      : cloneElement(baseElement as ReactElement<Record<string, unknown>>, mergedProps, children)
  ) as EntityLinkElement;
}
