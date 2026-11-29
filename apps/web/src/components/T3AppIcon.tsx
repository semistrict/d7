// The production icon, as GitHub shows the T3 Code app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/t3-black-web-apple-touch-180.png";
import { isDockyardCloud } from "../cloud/publicConfig";

export function T3AppIcon(props: { readonly className?: string }) {
  if (isDockyardCloud()) {
    return (
      <svg
        viewBox="0 0 32 32"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden
        className={props.className}
      >
        <rect x="1" y="1" width="30" height="30" rx="3" fill="var(--primary)" />
        <rect
          x="3.5"
          y="3.5"
          width="25"
          height="25"
          rx="1.5"
          stroke="var(--primary-foreground)"
          strokeOpacity="0.35"
          strokeWidth="1"
        />
        <text
          x="16"
          y="21"
          textAnchor="middle"
          fill="var(--primary-foreground)"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          fontSize="14"
          fontWeight="800"
          letterSpacing="-0.5"
        >
          D7
        </text>
      </svg>
    );
  }
  return <img src={appIconUrl} alt="" className={props.className} />;
}
