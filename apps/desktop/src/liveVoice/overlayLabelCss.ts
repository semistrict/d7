export function createDesktopOverlayLabelCss(options: {
  readonly selector: string;
  readonly bottomPx?: number;
  readonly borderColor?: string;
}): string {
  const bottom = options.bottomPx ?? 8;
  const borderColor = options.borderColor ?? "rgba(148, 163, 184, 0.28)";
  return `
  ${options.selector} {
    position: absolute;
    left: 50%;
    bottom: ${bottom}px;
    transform: translateX(-50%) translateY(6px) scale(0.96);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    padding: 5px 12px;
    border-radius: 14px;
    border: 1px solid ${borderColor};
    background: rgba(8, 11, 22, 0.86);
    color: rgba(241, 245, 249, 0.95);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
    font-size: 11px;
    font-weight: 500;
    letter-spacing: 0.01em;
    white-space: nowrap;
    pointer-events: none;
    opacity: 0;
    transition: opacity 150ms ease, transform 180ms cubic-bezier(0.22, 1, 0.36, 1), border-color 160ms ease, color 160ms ease;
  }
  ${options.selector}.visible {
    opacity: 1;
    transform: translateX(-50%) translateY(0) scale(1);
  }
  `;
}
