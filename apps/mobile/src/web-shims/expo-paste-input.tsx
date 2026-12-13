import { View, type ViewProps } from "react-native";

export interface PasteEventPayload {
  type: "text" | "images" | "unsupported";
  value?: string;
  uris?: string[];
}

export function TextInputWrapper({
  onPaste: _onPaste,
  ...props
}: ViewProps & { onPaste?: (payload: PasteEventPayload) => void }) {
  return <View {...props} />;
}
