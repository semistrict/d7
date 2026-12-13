import { Text, View, type ViewProps } from "react-native";

export type AccessibilityLabels = Record<string, string>;
export type MarkdownCodeBlock = { code: string; language?: string };
export type MarkdownImageBlock = { url: string; alt?: string };
export type MarkdownLinkOccurrence = { url: string; text?: string };
export type MarkdownImageOccurrence = { url: string; alt?: string };
export type MarkdownImageSource = { uri: string; headers?: Record<string, string> };
export type MarkdownStyle = Record<string, unknown>;
export type SelectionCopyEvent = { nativeEvent: { text: string } };
export type TextSelectionMenuConfig = Record<string, unknown>;
export type LinkPillContent = Record<string, unknown>;
export type HighlightLayoutEvent = Record<string, unknown>;
export type RenderedTextChangeEvent = Record<string, unknown>;
export type TextHighlight = Record<string, unknown>;
export type TextPressEvent = Record<string, unknown>;

export function EnrichedMarkdownText({
  markdown,
  style,
}: ViewProps & { markdown?: string; [key: string]: unknown }) {
  return (
    <View style={style}>
      <Text selectable>{markdown ?? ""}</Text>
    </View>
  );
}
