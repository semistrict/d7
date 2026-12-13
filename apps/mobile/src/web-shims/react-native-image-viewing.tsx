import { T } from "gt-react-native";
import { Image, Pressable, Text, View } from "react-native";

export default function ImageView({
  images,
  imageIndex = 0,
  visible,
  onRequestClose,
}: {
  images: ReadonlyArray<{ uri?: string }>;
  imageIndex?: number;
  visible: boolean;
  onRequestClose: () => void;
  [key: string]: unknown;
}) {
  if (!visible) return null;
  const current = images[imageIndex];
  return (
    <View
      style={{
        position: "fixed" as unknown as "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        backgroundColor: "rgba(0,0,0,0.92)",
        zIndex: 2000,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Pressable
        onPress={onRequestClose}
        style={{
          position: "absolute",
          top: 16,
          right: 16,
          paddingHorizontal: 14,
          paddingVertical: 8,
          borderRadius: 999,
          backgroundColor: "rgba(255,255,255,0.16)",
        }}
      >
        <Text style={{ color: "#ffffff", fontWeight: "600" }}>
          <T>Close</T>
        </Text>
      </Pressable>
      {current?.uri ? (
        <Image
          source={{ uri: current.uri }}
          resizeMode="contain"
          style={{ width: "92%", height: "84%" }}
        />
      ) : null}
    </View>
  );
}
