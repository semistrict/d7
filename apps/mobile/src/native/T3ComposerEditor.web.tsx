import { useEffect, useImperativeHandle, useRef, useState } from "react";
import { TextInput, type TextInputInstance } from "react-native";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { useScaledTextRole } from "../features/settings/appearance/useScaledTextRole";
import type { ComposerEditorProps, ComposerEditorSelection } from "./T3ComposerEditor.types";

const MIN_EDITOR_HEIGHT = 24;
const MAX_EDITOR_HEIGHT = 140;

export function ComposerEditor({
  ref,
  skills: _skills,
  models: _models,
  context: _context,
  clipboardFragment: _clipboardFragment,
  onPasteContext: _onPasteContext,
  onContextPress: _onContextPress,
  selection,
  onPasteImages: _onPasteImages,
  onPasteImagesPending: _onPasteImagesPending,
  onPasteText: _onPasteText,
  style,
  textStyle,
  contentInsetVertical = 0,
  singleLineCentered: _singleLineCentered,
  placeholderHint: _placeholderHint,
  enterBehavior,
  submitTitle: _submitTitle,
  alternateSubmitTitle: _alternateSubmitTitle,
  readResetGeneration: _readResetGeneration,
  readOnly = false,
  onContentSizeChange,
  onSubmit,
  onSelectionChange,
  ...props
}: ComposerEditorProps) {
  const inputRef = useRef<TextInputInstance>(null);
  const lastReportedSelectionRef = useRef<ComposerEditorSelection | null>(null);
  const [measuredHeight, setMeasuredHeight] = useState(MIN_EDITOR_HEIGHT);
  const bodyText = useScaledTextRole("body");
  const fontFamily = useAppearancePreferences().fontFamilies.regular;

  const syncDomHeight = (text?: string) => {
    const node = inputRef.current as unknown as HTMLTextAreaElement | HTMLInputElement | null;
    if (!node || typeof node.scrollHeight !== "number") return;
    if (node instanceof HTMLTextAreaElement) {
      node.style.height = "0px";
      const next =
        text === ""
          ? MIN_EDITOR_HEIGHT
          : Math.min(MAX_EDITOR_HEIGHT, Math.max(MIN_EDITOR_HEIGHT, node.scrollHeight));
      node.style.height = `${next}px`;
      setMeasuredHeight(next);
      onContentSizeChange?.({ width: node.clientWidth, height: next });
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-measures textarea height when draft text changes
  useEffect(() => {
    syncDomHeight(props.value);
  }, [props.value, syncDomHeight]);

  // Only push programmatic selection changes to the DOM; passing `selection` as a controlled
  // TextInput prop resets the browser caret to 0 on every keystroke and makes text type backwards.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies external programmatic selection updates without overriding live user typing caret
  useEffect(() => {
    if (!selection) return;
    const last = lastReportedSelectionRef.current;
    if (last && last.start === selection.start && last.end === selection.end) return;
    const node = inputRef.current as unknown as HTMLTextAreaElement | HTMLInputElement | null;
    if (node && typeof node.setSelectionRange === "function") {
      try {
        node.setSelectionRange(selection.start, selection.end);
      } catch {
        // Ignore selection errors on unfocused/hidden elements.
      }
    }
  }, [selection]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => inputRef.current?.focus(),
      blur: () => inputRef.current?.blur(),
      setSelection: (nextSelection) => {
        lastReportedSelectionRef.current = nextSelection;
        const node = inputRef.current as unknown as HTMLTextAreaElement | HTMLInputElement | null;
        if (node && typeof node.setSelectionRange === "function") {
          node.setSelectionRange(nextSelection.start, nextSelection.end);
        }
      },
      flushPendingInput: async () => false,
    }),
    [],
  );

  const effectiveEnterBehavior = enterBehavior ?? "send";

  return (
    <TextInput
      ref={inputRef}
      {...props}
      editable={(props.editable ?? true) && !readOnly}
      numberOfLines={1}
      onSelectionChange={(event) => {
        const next = event.nativeEvent.selection;
        lastReportedSelectionRef.current = next;
        onSelectionChange?.(next);
      }}
      onChange={() => {
        syncDomHeight();
      }}
      onKeyPress={(event) => {
        const native = event.nativeEvent as unknown as {
          key?: string;
          shiftKey?: boolean;
          metaKey?: boolean;
          ctrlKey?: boolean;
        };
        if (native.key === "Enter" && !native.shiftKey) {
          const isChord = Boolean(native.metaKey || native.ctrlKey);
          if (effectiveEnterBehavior === "send" || isChord) {
            event.preventDefault?.();
            onSubmit?.(isChord && effectiveEnterBehavior === "send");
          }
        }
      }}
      multiline={props.multiline ?? true}
      placeholderTextColorClassName="accent-placeholder"
      className="text-foreground"
      style={[
        {
          flex: 1,
          minHeight: MIN_EDITOR_HEIGHT,
          maxHeight: MAX_EDITOR_HEIGHT,
          height: measuredHeight,
          fontFamily,
          ...bodyText,
          paddingVertical: contentInsetVertical,
          outlineStyle: "none",
          resize: "none",
          overflowY: measuredHeight >= MAX_EDITOR_HEIGHT ? "auto" : "hidden",
        } as never,
        style,
        textStyle,
      ]}
    />
  );
}

export type {
  ComposerEditorHandle,
  ComposerEditorProps,
  ComposerEditorSelection,
  ComposerTextPaste,
} from "./T3ComposerEditor.types";
