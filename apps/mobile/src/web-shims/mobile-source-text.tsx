import { ScrollView, Text, type ViewProps } from "react-native";

export function SourceText({
  text,
  style,
}: ViewProps & {
  text?: string;
  [key: string]: unknown;
}) {
  return (
    <ScrollView style={style} horizontal>
      <Text
        selectable
        style={{
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
          fontSize: 13,
          lineHeight: 19,
        }}
      >
        {text ?? ""}
      </Text>
    </ScrollView>
  );
}
