import { part, plural, useGT } from "gt-react";
import { UsersIcon } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "~/lib/utils";
import { DockyardMemberAvatar } from "../DockyardMemberAvatar";
import { useDockyardContext } from "../DockyardOrgSwitcher";
import { Input, type InputProps } from "../../ui/input";
import { Textarea, type TextareaProps } from "../../ui/textarea";
import {
  detectActiveMentionTrigger,
  matchMentionCandidates,
  type ActiveMentionTrigger,
  type MentionCandidate,
} from "./mentions";

const MAX_VISIBLE_CANDIDATES = 8;

function MentionAutocompleteMenu({
  listId,
  candidates,
  activeIndex,
  side,
  onHoverIndex,
  onSelect,
}: {
  readonly listId: string;
  readonly candidates: ReadonlyArray<MentionCandidate>;
  readonly activeIndex: number;
  readonly side: "top" | "bottom";
  readonly onHoverIndex: (index: number) => void;
  readonly onSelect: (candidate: MentionCandidate) => void;
}) {
  const gt = useGT();
  return (
    <div
      id={listId}
      role="listbox"
      aria-label={gt`Mention people or teams`}
      data-mention-menu="true"
      className={cn(
        "absolute left-0 z-50 w-72 max-w-full rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg",
        side === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5",
      )}
    >
      <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
        {candidates.map((candidate, index) => {
          const active = index === activeIndex;
          return (
            <button
              key={`${candidate.kind}:${candidate.id}`}
              id={`${listId}-option-${index}`}
              type="button"
              role="option"
              aria-selected={active}
              onMouseEnter={() => onHoverIndex(index)}
              onMouseDown={(event) => {
                // Keep focus on the input while selecting with the pointer.
                event.preventDefault();
              }}
              onClick={() => onSelect(candidate)}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
              )}
            >
              {candidate.kind === "user" ? (
                <DockyardMemberAvatar
                  displayName={candidate.displayName}
                  avatarUrl={candidate.avatarUrl}
                  size="xs"
                  tone={candidate.isSelf ? "primary" : "info"}
                />
              ) : (
                <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-secondary text-secondary-foreground">
                  <UsersIcon aria-hidden="true" className="size-2.5" />
                </span>
              )}
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                {candidate.displayName}
              </span>
              <span className="shrink-0 truncate font-mono text-2xs text-muted-foreground">
                {candidate.kind === "team"
                  ? gt`@${{ slug: candidate.handle }} · ${plural(
                      { count: candidate.memberCount },
                      {
                        one: part`${{ count: candidate.memberCount }} member`,
                        other: part`${{ count: candidate.memberCount }} members`,
                      },
                    )}`
                  : `@${candidate.handle}`}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function useMentionFieldState<ElementType extends HTMLInputElement | HTMLTextAreaElement>({
  value,
  onValueChange,
  elementRef,
}: {
  readonly value: string;
  readonly onValueChange: (nextValue: string) => void;
  readonly elementRef: React.RefObject<ElementType | null>;
}) {
  const context = useDockyardContext();
  const listId = useId();
  const [trigger, setTrigger] = useState<ActiveMentionTrigger | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const pendingSelectionRef = useRef<{ expectedValue: string; caret: number } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize native DOM caret position immediately after controlled mention insertion commits.
  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending || value !== pending.expectedValue) return;
    pendingSelectionRef.current = null;
    const el = elementRef.current;
    if (!el || el.value !== pending.expectedValue) return;
    el.focus();
    el.setSelectionRange(pending.caret, pending.caret);
  }, [value, elementRef]);

  const candidates =
    context && trigger
      ? matchMentionCandidates(context, trigger.query).slice(0, MAX_VISIBLE_CANDIDATES)
      : [];
  const menuOpen = trigger !== null && candidates.length > 0;
  const activeIndex = menuOpen ? Math.min(highlightedIndex, candidates.length - 1) : 0;

  const syncTriggerFromTarget = (target: ElementType, nextValue: string) => {
    if (!context) {
      if (trigger !== null) setTrigger(null);
      return;
    }
    const caret = target.selectionStart ?? nextValue.length;
    const detected = detectActiveMentionTrigger(nextValue, caret);
    setTrigger(detected);
    setHighlightedIndex(0);
  };

  const selectCandidate = (candidate: MentionCandidate) => {
    if (!trigger) return;
    const inserted = `@${candidate.handle} `;
    const before = value.slice(0, trigger.rangeStart);
    const after = value.slice(trigger.rangeEnd);
    const trailingTrimmed = after.startsWith(" ") ? after.slice(1) : after;
    const nextValue = `${before}${inserted}${trailingTrimmed}`;
    const nextCaret = before.length + inserted.length;
    pendingSelectionRef.current = { expectedValue: nextValue, caret: nextCaret };
    onValueChange(nextValue);
    setTrigger(null);
    setHighlightedIndex(0);
  };

  const handleMenuKeyDown = (event: KeyboardEvent<ElementType>): boolean => {
    if (!menuOpen || event.nativeEvent.isComposing) return false;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlightedIndex((current) => (current + 1) % candidates.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlightedIndex((current) => (current - 1 + candidates.length) % candidates.length);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      const chosen = candidates[activeIndex];
      if (chosen) {
        event.preventDefault();
        event.stopPropagation();
        selectCandidate(chosen);
        return true;
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setTrigger(null);
      return true;
    }
    return false;
  };

  const dismissMenu = () => {
    setTrigger(null);
  };

  return {
    listId,
    candidates,
    menuOpen,
    activeIndex,
    setHighlightedIndex,
    syncTriggerFromTarget,
    selectCandidate,
    handleMenuKeyDown,
    dismissMenu,
  };
}

export interface MentionTextareaProps extends Omit<TextareaProps, "value" | "onChange"> {
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly menuSide?: "top" | "bottom";
}

export function MentionTextarea({
  value,
  onValueChange,
  menuSide = "bottom",
  onKeyDown,
  onBlur,
  onSelect,
  onClick,
  ...rest
}: MentionTextareaProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const state = useMentionFieldState({
    value,
    onValueChange,
    elementRef: textareaRef,
  });

  return (
    <div className="relative w-full">
      <Textarea
        ref={textareaRef}
        value={value}
        aria-expanded={state.menuOpen ? true : undefined}
        aria-controls={state.menuOpen ? state.listId : undefined}
        aria-activedescendant={
          state.menuOpen ? `${state.listId}-option-${state.activeIndex}` : undefined
        }
        onChange={(event) => {
          const nextValue = event.target.value;
          onValueChange(nextValue);
          state.syncTriggerFromTarget(event.target, nextValue);
        }}
        onKeyDown={(event) => {
          if (!state.handleMenuKeyDown(event)) {
            onKeyDown?.(event);
          }
        }}
        onBlur={(event) => {
          state.dismissMenu();
          onBlur?.(event);
        }}
        onSelect={(event) => {
          state.syncTriggerFromTarget(event.currentTarget, event.currentTarget.value);
          onSelect?.(event);
        }}
        onClick={(event) => {
          state.syncTriggerFromTarget(event.currentTarget, event.currentTarget.value);
          onClick?.(event);
        }}
        {...rest}
      />
      {state.menuOpen ? (
        <MentionAutocompleteMenu
          listId={state.listId}
          candidates={state.candidates}
          activeIndex={state.activeIndex}
          side={menuSide}
          onHoverIndex={state.setHighlightedIndex}
          onSelect={state.selectCandidate}
        />
      ) : null}
    </div>
  );
}

export interface MentionInputProps extends Omit<
  InputProps,
  "value" | "onChange" | "onValueChange"
> {
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly menuSide?: "top" | "bottom";
}

export function MentionInput({
  value,
  onValueChange,
  menuSide = "bottom",
  onKeyDown,
  onBlur,
  onSelect,
  onClick,
  ...rest
}: MentionInputProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const state = useMentionFieldState({
    value,
    onValueChange,
    elementRef: inputRef,
  });

  return (
    <div className="relative w-full">
      <Input
        ref={inputRef}
        value={value}
        aria-expanded={state.menuOpen ? true : undefined}
        aria-controls={state.menuOpen ? state.listId : undefined}
        aria-activedescendant={
          state.menuOpen ? `${state.listId}-option-${state.activeIndex}` : undefined
        }
        onChange={(event) => {
          const nextValue = event.target.value;
          onValueChange(nextValue);
          state.syncTriggerFromTarget(event.target, nextValue);
        }}
        onKeyDown={(event) => {
          if (!state.handleMenuKeyDown(event)) {
            onKeyDown?.(event);
          }
        }}
        onBlur={(event) => {
          state.dismissMenu();
          onBlur?.(event);
        }}
        onSelect={(event) => {
          state.syncTriggerFromTarget(event.currentTarget, event.currentTarget.value);
          onSelect?.(event);
        }}
        onClick={(event) => {
          state.syncTriggerFromTarget(event.currentTarget, event.currentTarget.value);
          onClick?.(event);
        }}
        {...rest}
      />
      {state.menuOpen ? (
        <MentionAutocompleteMenu
          listId={state.listId}
          candidates={state.candidates}
          activeIndex={state.activeIndex}
          side={menuSide}
          onHoverIndex={state.setHighlightedIndex}
          onSelect={state.selectCandidate}
        />
      ) : null}
    </div>
  );
}
