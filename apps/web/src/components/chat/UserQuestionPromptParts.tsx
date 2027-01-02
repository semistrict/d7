import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import { useGT } from "gt-react";
import { CheckIcon, PenLineIcon } from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import ChatMarkdown from "../ChatMarkdown";
import { RichText } from "../RichText";
import { Badge } from "../ui/badge";
import { CheckboxMark } from "../ui/checkbox";
import { Kbd } from "../ui/kbd";
import { QuestionOptionPreviewDisclosure } from "./QuestionOptionPreviewDisclosure";

export interface QuestionTabItem {
  readonly id: string;
  readonly header: string;
  readonly answered: boolean;
}

/**
 * Drawn with ui/radio-group's look instead of using its Radio: Radio only checks inside a
 * RadioGroup, whose arrow keys select options and would trip the single-select auto-advance.
 */
export function QuestionOptionRadio({ checked }: { readonly checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5 forced-colors:bg-[Highlight]" />
      ) : null}
    </span>
  );
}

export function QuestionTabList({
  items,
  activeIndex,
  onSelectIndex,
  asSpan = false,
  className,
}: {
  readonly items: ReadonlyArray<QuestionTabItem>;
  readonly activeIndex: number;
  readonly onSelectIndex: (index: number) => void;
  /** Use spans when nested inside a CollapsibleTrigger button to keep valid HTML. */
  readonly asSpan?: boolean;
  readonly className?: string;
}) {
  const gt = useGT();
  return (
    <div
      role="tablist"
      aria-label={gt`Questions`}
      className={cn("flex min-w-0 flex-wrap items-center gap-1", className)}
      onClick={
        asSpan
          ? (event) => {
              event.stopPropagation();
            }
          : undefined
      }
    >
      {items.map((item, index) => {
        const isActive = index === activeIndex;
        const tabClassName = cn(
          "inline-flex max-w-36 cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-2xs font-medium transition-colors",
          isActive
            ? "bg-primary/14 text-foreground ring-1 ring-primary/30"
            : item.answered
              ? "bg-muted/50 text-foreground/80 hover:bg-muted"
              : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
        );
        const content = (
          <>
            {item.answered ? (
              <CheckIcon className="size-3 shrink-0 text-primary" aria-hidden />
            ) : null}
            <span className="truncate">{item.header}</span>
          </>
        );
        if (asSpan) {
          return (
            <span
              key={item.id}
              role="tab"
              tabIndex={0}
              aria-selected={isActive}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onSelectIndex(index);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                onSelectIndex(index);
              }}
              className={tabClassName}
              dir={textDirection(item.header)}
            >
              {content}
            </span>
          );
        }
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onSelectIndex(index)}
            className={tabClassName}
            dir={textDirection(item.header)}
          >
            {content}
          </button>
        );
      })}
    </div>
  );
}

export function QuestionPromptText({
  question,
  body,
  cwd,
  threadRef,
  textAlignClassName,
  questionClassName,
}: {
  readonly question: string;
  readonly body?: string | undefined;
  readonly cwd: string | undefined;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly textAlignClassName?: string;
  readonly questionClassName?: string;
}) {
  return (
    <>
      <ChatMarkdown
        text={question}
        cwd={cwd}
        threadRef={threadRef}
        lineBreaks
        className={cn(
          "text-sm font-medium text-foreground/90",
          textAlignClassName,
          questionClassName,
        )}
      />
      {body ? (
        <ChatMarkdown
          text={body}
          cwd={cwd}
          threadRef={threadRef}
          lineBreaks
          className={cn("mt-1 text-xs text-muted-foreground", textAlignClassName)}
        />
      ) : null}
    </>
  );
}

export function QuestionOptionRow({
  option,
  multiSelect,
  selected,
  disabled,
  readOnly = false,
  textAlignClassName,
  shortcutLabel,
  wasAssumed = false,
  wasAnswered = false,
  cwd,
  threadRef,
  onSelect,
}: {
  readonly option: OrchestrationV2UserInputQuestion["options"][number];
  readonly multiSelect: boolean;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly readOnly?: boolean;
  readonly textAlignClassName?: string;
  readonly shortcutLabel?: string;
  readonly wasAssumed?: boolean;
  readonly wasAnswered?: boolean;
  readonly cwd: string | undefined;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  // The preview disclosure sits outside the button: it can hold links, and a click on a single-select option advances.
  return (
    <div>
      <button
        type="button"
        aria-pressed={selected}
        disabled={disabled || readOnly}
        onClick={onSelect}
        className={cn(
          textAlignClassName,
          "group flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 pe-1 sm:ps-1.5 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
          selected ? "bg-primary/8 text-foreground" : "text-foreground/75 hover:bg-muted/35",
          disabled
            ? "cursor-not-allowed opacity-50"
            : readOnly
              ? "cursor-default opacity-80 hover:bg-transparent"
              : "cursor-pointer",
        )}
      >
        {/* The h-5 slots match the label's line box, so the indicator and shortcut stay on its first line. */}
        <span className="pointer-events-none flex h-5 shrink-0 items-center">
          {multiSelect ? (
            <CheckboxMark checked={selected} />
          ) : (
            <QuestionOptionRadio checked={selected} />
          )}
        </span>
        <div className="min-w-0 flex-1 flex flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium" dir={textDirection(option.label)}>
              {option.label}
            </span>
            {option.recommended ? (
              <Badge variant="info" size="sm">
                {gt`Recommended`}
              </Badge>
            ) : null}
            {wasAssumed ? (
              <Badge variant="info" size="sm">
                {gt`Proceeded with`}
              </Badge>
            ) : null}
            {wasAnswered ? (
              <Badge variant="success" size="sm">
                {gt`Your answer`}
              </Badge>
            ) : null}
          </div>
          {option.description && option.description !== option.label ? (
            <RichText
              text={option.description}
              inline
              inert
              className="text-secondary-label text-2xs"
            />
          ) : null}
        </div>
        {shortcutLabel !== undefined ? (
          <span className="flex h-5 min-w-7 shrink-0 items-center justify-end sm:min-w-6">
            <Kbd>{shortcutLabel}</Kbd>
          </span>
        ) : null}
      </button>
      {option.preview?.trim() ? (
        <QuestionOptionPreviewDisclosure
          optionLabel={option.label}
          preview={option.preview}
          cwd={cwd}
          threadRef={threadRef}
          className="ps-9 pe-2 pb-1.5 sm:ps-8"
        />
      ) : null}
    </div>
  );
}

/** Inline composer trigger row: tapping "Other" focuses the composer editor right below. */
export function QuestionOtherTriggerRow({
  multiSelect,
  selected,
  highlighted,
  disabled,
  label,
  textAlignClassName,
  onClick,
}: {
  readonly multiSelect: boolean;
  readonly selected: boolean;
  readonly highlighted: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly textAlignClassName?: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        textAlignClassName,
        "group flex w-full items-center gap-2.5 rounded-md bg-transparent py-1.5 ps-2 pe-1 sm:ps-1.5 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25",
        selected
          ? "bg-primary/8 text-foreground"
          : highlighted
            ? "bg-muted/35 text-foreground"
            : "text-muted-foreground hover:bg-muted/35 hover:text-foreground",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
      )}
    >
      <span className="pointer-events-none flex h-5 shrink-0 items-center">
        {multiSelect ? (
          <CheckboxMark checked={selected} />
        ) : (
          <QuestionOptionRadio checked={selected} />
        )}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
        <PenLineIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
        <span className="truncate">{label}</span>
      </span>
    </button>
  );
}

/**
 * Selectable "Other" option row with an inline auto-growing input right inside the option list,
 * used when there is no chat composer below the question (e.g., modal/sheet review).
 */
export function QuestionOtherInlineRow({
  multiSelect,
  hasOptions,
  value,
  editable,
  disabled,
  textAlignClassName,
  onChange,
  onFocusChange,
  onEnterSubmit,
}: {
  readonly multiSelect: boolean;
  readonly hasOptions: boolean;
  readonly value: string;
  readonly editable: boolean;
  readonly disabled: boolean;
  readonly textAlignClassName?: string;
  readonly onChange: (nextValue: string) => void;
  readonly onFocusChange?: (focused: boolean) => void;
  readonly onEnterSubmit?: () => void;
}) {
  const gt = useGT();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [focused, setFocused] = useState(false);

  const hasText = value.trim().length > 0;
  const selected = hasText || (!multiSelect && focused);
  const placeholder = !hasOptions
    ? gt`Type your answer…`
    : multiSelect
      ? gt`Other: add your own answer…`
      : gt`Other: type your own answer…`;

  if (!editable) {
    if (!hasText) return null;
    return (
      <div
        className={cn(
          textAlignClassName,
          "flex w-full items-start gap-2.5 rounded-md bg-primary/8 py-1.5 ps-2 pe-1 text-foreground sm:ps-1.5",
        )}
      >
        {hasOptions ? (
          <span className="pointer-events-none flex h-5 shrink-0 items-center">
            {multiSelect ? <CheckboxMark checked /> : <QuestionOptionRadio checked />}
          </span>
        ) : null}
        <span className="flex min-w-0 flex-1 items-start gap-1.5">
          <PenLineIcon className="mt-0.5 size-3.5 shrink-0 opacity-70" aria-hidden />
          <RichText text={value} className="min-w-0 flex-1 text-sm text-foreground" />
        </span>
      </div>
    );
  }

  return (
    <div
      onMouseDown={(event) => {
        if (disabled || event.target === inputRef.current) return;
        event.preventDefault();
        inputRef.current?.focus();
      }}
      onClick={() => {
        if (!disabled) inputRef.current?.focus();
      }}
      className={cn(
        textAlignClassName,
        "group flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 pe-1 sm:ps-1.5 transition-colors duration-150 focus-within:ring-1 focus-within:ring-inset focus-within:ring-primary/25",
        selected
          ? "bg-primary/8 text-foreground"
          : focused
            ? "bg-muted/35 text-foreground"
            : "text-muted-foreground hover:bg-muted/35 hover:text-foreground",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-text",
      )}
    >
      {hasOptions ? (
        <span className="pointer-events-none flex h-5 shrink-0 items-center">
          {multiSelect ? (
            <CheckboxMark checked={selected} />
          ) : (
            <QuestionOptionRadio checked={selected} />
          )}
        </span>
      ) : null}
      <div className="flex min-w-0 flex-1 items-start gap-1.5">
        <PenLineIcon className="mt-0.5 size-3.5 shrink-0 opacity-70" aria-hidden />
        <div className="grid min-w-0 flex-1 text-sm leading-5">
          <span
            aria-hidden
            className="invisible col-start-1 row-start-1 max-h-32 overflow-hidden whitespace-pre-wrap break-words"
          >
            {value ? `${value} ` : placeholder}
          </span>
          <textarea
            ref={inputRef}
            rows={1}
            disabled={disabled}
            value={value}
            placeholder={placeholder}
            aria-label={placeholder}
            dir={value ? textDirection(value) : undefined}
            onFocus={() => {
              setFocused(true);
              onFocusChange?.(true);
            }}
            onBlur={() => {
              setFocused(false);
              onFocusChange?.(false);
            }}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing &&
                onEnterSubmit
              ) {
                event.preventDefault();
                onEnterSubmit();
              }
            }}
            className="col-start-1 row-start-1 max-h-32 w-full resize-none overflow-y-auto bg-transparent text-sm leading-5 text-foreground placeholder:text-muted-foreground focus:outline-none disabled:cursor-not-allowed"
          />
        </div>
      </div>
    </div>
  );
}
