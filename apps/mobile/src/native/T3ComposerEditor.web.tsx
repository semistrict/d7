import { useImperativeHandle, useRef } from "react";
import { TextInput, type TextInputInstance } from "react-native";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { useScaledTextRole } from "../features/settings/appearance/useScaledTextRole";
import type { ComposerEditorProps } from "./T3ComposerEditor.types";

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
  ...props
}: ComposerEditorProps) {
  const inputRef = useRef<TextInputInstance>(null);
  const bodyText = useScaledTextRole("body");
  const fontFamily = useAppearancePreferences().fontFamilies.regular;

  useImperativeHandle(
    ref,
    () => ({
      focus: () => inputRef.current?.focus(),
      blur: () => inputRef.current?.blur(),
      setSelection: (nextSelection) =>
        inputRef.current?.setSelection?.(nextSelection.start, nextSelection.end),
      flushPendingInput: async () => {},
    }),
    [],
  );

  return (
    <TextInput
      ref={inputRef}
      {...props}
      editable={(props.editable ?? true) && !readOnly}
      selection={selection}
      onSelectionChange={(event) => props.onSelectionChange?.(event.nativeEvent.selection)}
      onContentSizeChange={(event) => onContentSizeChange?.(event.nativeEvent.contentSize)}
      onKeyPress={(event) => {
        const native = event.nativeEvent as unknown as {
          key?: string;
          shiftKey?: boolean;
          metaKey?: boolean;
          ctrlKey?: boolean;
        };
        if (native.key === "Enter" && !native.shiftKey) {
          const isChord = Boolean(native.metaKey || native.ctrlKey);
          if (enterBehavior === "send" || isChord) {
            event.preventDefault?.();
            onSubmit?.(isChord && enterBehavior === "send");
          }
        }
      }}
      multiline={props.multiline ?? true}
      placeholderTextColorClassName="accent-placeholder"
      className="text-foreground"
      style={[
        {
          flex: 1,
          minHeight: 24,
          fontFamily,
          ...bodyText,
          paddingVertical: contentInsetVertical,
          outlineStyle: "none",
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
