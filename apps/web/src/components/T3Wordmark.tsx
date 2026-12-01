import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 36 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="1" y="2" width="34" height="20" rx="2.5" stroke="currentColor" strokeWidth="1.75" />
      <text
        x="18"
        y="16"
        textAnchor="middle"
        fill="currentColor"
        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        fontSize="12.5"
        fontWeight="800"
        letterSpacing="0.5"
      >
        D7
      </text>
    </svg>
  );
}
