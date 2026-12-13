import type { Content, PhrasingContent, Root, TableRow } from "mdast";
import { useMemo, type ReactNode } from "react";
import { Linking, ScrollView, Text, View } from "react-native";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import type {
  NativeMarkdownTextStyle,
  SelectableMarkdownTextProps,
} from "./SelectableMarkdownText.types";

const markdownParser = unified().use(remarkParse).use(remarkGfm);

function openHref(href: string, onLinkPress?: (url: string) => void) {
  if (onLinkPress) {
    onLinkPress(href);
    return;
  }
  if (/^https?:|^mailto:/i.test(href)) {
    void Linking.openURL(href);
  }
}

function renderInline(
  nodes: ReadonlyArray<PhrasingContent>,
  style: NativeMarkdownTextStyle,
  onLinkPress?: (url: string) => void,
  keyPrefix = "",
): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.type) {
      case "text":
        return <Text key={key}>{node.value}</Text>;
      case "strong":
        return (
          <Text key={key} style={{ fontWeight: "700", color: style.strongColor }}>
            {renderInline(node.children, style, onLinkPress, key)}
          </Text>
        );
      case "emphasis":
        return (
          <Text key={key} style={{ fontStyle: "italic" }}>
            {renderInline(node.children, style, onLinkPress, key)}
          </Text>
        );
      case "delete":
        return (
          <Text key={key} style={{ textDecorationLine: "line-through", color: style.mutedColor }}>
            {renderInline(node.children, style, onLinkPress, key)}
          </Text>
        );
      case "inlineCode":
        return (
          <Text
            key={key}
            style={{
              fontFamily: style.monoFontFamily || "ui-monospace, SFMono-Regular, Menlo, monospace",
              color: style.inlineCodeColor,
              backgroundColor: style.codeBackgroundColor,
              fontSize: Math.max(11, style.fontSize * 0.9),
            }}
          >
            {` ${node.value} `}
          </Text>
        );
      case "link":
        return (
          <Text
            key={key}
            onPress={() => openHref(node.url, onLinkPress)}
            style={{ color: style.linkColor, textDecorationLine: "underline" }}
          >
            {renderInline(node.children, style, onLinkPress, key)}
          </Text>
        );
      case "break":
        return <Text key={key}>{"\n"}</Text>;
      case "image":
        return (
          <Text key={key} style={{ color: style.mutedColor }}>
            {node.alt || node.url}
          </Text>
        );
      default:
        return "value" in node && typeof node.value === "string" ? (
          <Text key={key}>{node.value}</Text>
        ) : null;
    }
  });
}

function nodeKey(
  node: { position?: { start?: { offset?: number } }; type: string },
  prefix: string,
  slot: number,
): string {
  const offset = node.position?.start?.offset;
  return offset !== undefined
    ? `${prefix}-${node.type}-${offset}`
    : `${prefix}-${node.type}-${slot}`;
}

function renderBlock(
  node: Content,
  style: NativeMarkdownTextStyle,
  onLinkPress?: (url: string) => void,
  key = "",
): ReactNode {
  const baseTextStyle = {
    color: style.color,
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    lineHeight: style.lineHeight,
  };

  switch (node.type) {
    case "paragraph":
      return (
        <Text key={key} selectable style={[baseTextStyle, { marginBottom: 8 }]}>
          {renderInline(node.children, style, onLinkPress, key)}
        </Text>
      );
    case "heading": {
      const size =
        style.headingFontSizes?.[node.depth - 1] ?? style.fontSize * (1.5 - node.depth * 0.1);
      return (
        <Text
          key={key}
          selectable
          style={{
            color: style.strongColor,
            fontFamily: style.headingFontFamily,
            fontWeight: "700",
            fontSize: size,
            lineHeight: Math.round(size * 1.35),
            marginTop: 10,
            marginBottom: 6,
          }}
        >
          {renderInline(node.children, style, onLinkPress, key)}
        </Text>
      );
    }
    case "code":
      return (
        <View
          key={key}
          style={{
            backgroundColor: style.codeBlockBackgroundColor,
            borderColor: style.dividerColor,
            borderWidth: 1,
            borderRadius: 8,
            padding: 12,
            marginTop: 4,
            marginBottom: 10,
          }}
        >
          {node.lang ? (
            <Text
              style={{
                color: style.mutedColor,
                fontSize: 11,
                marginBottom: 6,
                fontFamily:
                  style.monoFontFamily || "ui-monospace, SFMono-Regular, Menlo, monospace",
              }}
            >
              {node.lang}
            </Text>
          ) : null}
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <Text
              selectable
              style={{
                color: style.codeColor,
                fontFamily:
                  style.monoFontFamily || "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: Math.max(12, style.fontSize * 0.88),
                lineHeight: Math.round(style.lineHeight * 0.92),
              }}
            >
              {node.value}
            </Text>
          </ScrollView>
        </View>
      );
    case "list":
      return (
        <View key={key} style={{ marginBottom: 8, gap: 4 }}>
          {node.children.map((item, idx) => {
            const itemKey = nodeKey(item, key, idx);
            return (
              <View key={itemKey} style={{ flexDirection: "row", gap: 8 }}>
                <Text style={[baseTextStyle, { color: style.mutedColor }]}>
                  {node.ordered ? `${(node.start ?? 1) + idx}.` : "•"}
                </Text>
                <View style={{ flex: 1 }}>
                  {item.children.map((child, childIdx) =>
                    renderBlock(child, style, onLinkPress, nodeKey(child, itemKey, childIdx)),
                  )}
                </View>
              </View>
            );
          })}
        </View>
      );
    case "blockquote":
      return (
        <View
          key={key}
          style={{
            borderLeftWidth: 3,
            borderLeftColor: style.quoteMarkerColor,
            paddingLeft: 12,
            marginVertical: 6,
          }}
        >
          {node.children.map((child, idx) =>
            renderBlock(child, style, onLinkPress, `${key}-bq-${idx}`),
          )}
        </View>
      );
    case "thematicBreak":
      return (
        <View
          key={key}
          style={{
            height: 1,
            backgroundColor: style.dividerColor,
            marginVertical: 10,
          }}
        />
      );
    case "table":
      return (
        <ScrollView
          key={key}
          horizontal
          style={{
            marginVertical: 8,
            borderWidth: 1,
            borderColor: style.dividerColor,
            borderRadius: 8,
          }}
        >
          <View>
            {node.children.map((row: TableRow, rIdx: number) => {
              const rowKey = nodeKey(row, key, rIdx);
              return (
                <View
                  key={rowKey}
                  style={{
                    flexDirection: "row",
                    borderBottomWidth: rIdx < node.children.length - 1 ? 1 : 0,
                    borderBottomColor: style.dividerColor,
                    backgroundColor: rIdx === 0 ? style.codeBlockBackgroundColor : "transparent",
                  }}
                >
                  {row.children.map((cell, cIdx) => {
                    const cellKey = nodeKey(cell, rowKey, cIdx);
                    return (
                      <View key={cellKey} style={{ padding: 8, minWidth: 96 }}>
                        <Text
                          selectable
                          style={[baseTextStyle, rIdx === 0 ? { fontWeight: "600" } : undefined]}
                        >
                          {renderInline(cell.children, style, onLinkPress, cellKey)}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              );
            })}
          </View>
        </ScrollView>
      );
    default:
      return null;
  }
}

export function MobileEnrichedMarkdownText(props: SelectableMarkdownTextProps) {
  const tree = useMemo(() => {
    try {
      return markdownParser.parse(props.markdown) as Root;
    } catch {
      return null;
    }
  }, [props.markdown]);

  if (!tree) {
    return (
      <Text
        selectable
        style={{
          color: props.textStyle.color,
          fontFamily: props.textStyle.fontFamily,
          fontSize: props.textStyle.fontSize,
          lineHeight: props.textStyle.lineHeight,
        }}
      >
        {props.markdown}
      </Text>
    );
  }

  return (
    <View>
      {tree.children.map((node, index) =>
        renderBlock(node, props.textStyle, props.onLinkPress, nodeKey(node, "md", index)),
      )}
    </View>
  );
}
