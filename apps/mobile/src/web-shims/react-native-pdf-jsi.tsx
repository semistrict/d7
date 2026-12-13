import { useGT } from "gt-react-native";
import { View, type ViewProps } from "react-native";

export default function Pdf({
  source,
  style,
}: ViewProps & { source?: { uri?: string }; [key: string]: unknown }) {
  const gt = useGT();
  return (
    <View style={[{ flex: 1 }, style]}>
      {source?.uri ? (
        <iframe
          src={source.uri}
          sandbox="allow-downloads allow-popups"
          style={{ width: "100%", height: "100%", border: "none" }}
          title={gt`PDF preview`}
        />
      ) : null}
    </View>
  );
}
