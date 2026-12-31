import { useRef } from "react";
import { useGT } from "gt-react";

import { assignInputRef, useBlurSecureInputOnUnmount } from "~/lib/secureInput";
import { cn } from "~/lib/utils";

import { DraftInput, type DraftInputProps } from "../ui/draft-input";
import { Input, type InputProps } from "../ui/input";

type SecretInputProps = Omit<InputProps, "type" | "autoComplete" | "defaultValue" | "value"> & {
  /** Pass only the replacement draft as `value`. */
  readonly configured?: boolean;
  /** Shows the value unmasked, for a caller that renders its own reveal button. */
  readonly revealed?: boolean;
  readonly value: string;
  readonly onCommit?: DraftInputProps["onCommit"];
};

export function SecretInput({
  configured = false,
  revealed = false,
  placeholder,
  onCommit,
  ref,
  ...props
}: SecretInputProps) {
  const gt = useGT();
  const inputRef = useRef<HTMLInputElement>(null);
  useBlurSecureInputOnUnmount(inputRef);
  const setInputRef = (node: HTMLInputElement | null) => {
    inputRef.current = node;
    assignInputRef(ref, node);
  };
  // Masked with CSS instead of type="password", as t3chat does, so browsers and password managers
  // do not offer to save an API key as a site password. The placeholder stays readable.
  const shared = {
    ...props,
    ref: setInputRef,
    type: "text" as const,
    autoComplete: "off",
    spellCheck: false,
    autoCapitalize: "off",
    autoCorrect: "off",
    "data-secret-input": "true",
    "data-1p-ignore": true,
    "data-lpignore": "true",
    "data-bwignore": true,
    className: cn(
      !revealed &&
        "[&:has(input:not(:placeholder-shown))]:[-webkit-text-security:disc] [&:has(input:not(:placeholder-shown))]:[text-security:disc]",
      props.className,
    ),
    placeholder: configured ? gt`Saved, type to replace` : (placeholder ?? gt`Not set`),
  };
  if (onCommit) {
    return (
      <DraftInput
        {...shared}
        onCommit={(next) => {
          if (configured && next.trim() === "") return;
          onCommit(next);
        }}
      />
    );
  }
  return <Input {...shared} />;
}
