import { cx, type CxOptions } from "class-variance-authority";
import { twMerge } from "tailwind-merge";

// The web app's ~/lib/utils also loads composer storage and image decoders.
// Only expose the shared controls' class-name helper to the Worker.
export function cn(...inputs: CxOptions) {
  return twMerge(cx(inputs));
}
