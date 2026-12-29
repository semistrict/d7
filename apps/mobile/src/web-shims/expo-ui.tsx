import type { ReactNode } from "react";
import { Pressable, Text as RNText, View, type ViewProps } from "react-native";

export type MaterialColors = Record<string, string>;

function Passthrough({ children, style }: { children?: ReactNode; style?: ViewProps["style"] }) {
  return <View style={style}>{children}</View>;
}

export const Host = Passthrough;
export const RNHostView = Passthrough;
export const VStack = Passthrough;
export const HStack = ({
  children,
  style,
}: {
  children?: ReactNode;
  style?: ViewProps["style"];
}) => <View style={[{ flexDirection: "row", alignItems: "center" }, style]}>{children}</View>;
export const ZStack = Passthrough;
export const Spacer = () => <View style={{ flex: 1 }} />;
export const Text = ({ children }: { children?: ReactNode }) => <RNText>{children}</RNText>;
export const Image = () => <View />;
export const Button = ({
  children,
  label,
  onPress,
}: {
  children?: ReactNode;
  label?: string;
  onPress?: () => void;
}) => <Pressable onPress={onPress}>{children ?? <RNText>{label ?? ""}</RNText>}</Pressable>;
export const ColorPicker = Passthrough;
export const Picker = Passthrough;
export const Popover = Passthrough;
export const ProgressView = Passthrough;
export const Slider = Passthrough;
export const DatePicker = Passthrough;
export const DateTimePicker = Passthrough;
export const MaskedView = ({
  children,
  style,
}: {
  children?: ReactNode;
  maskElement?: ReactNode;
  style?: ViewProps["style"];
}) => <View style={style}>{children}</View>;

// SwiftUI / Jetpack Compose modifier factories (no-op on web)
const noopModifier = (..._args: unknown[]) => ({});
export const accessibilityElement = noopModifier;
export const accessibilityHidden = noopModifier;
export const accessibilityLabel = noopModifier;
export const accessibilityValue = noopModifier;
export const activityBackgroundTint = noopModifier;
export const buttonBorderShape = noopModifier;
export const buttonStyle = noopModifier;
export const clipped = noopModifier;
export const containerBackground = noopModifier;
export const datePickerStyle = noopModifier;
export const disabled = noopModifier;
export const environment = noopModifier;
export const fixedSize = noopModifier;
export const font = noopModifier;
export const foregroundStyle = noopModifier;
export const frame = noopModifier;
export const labelStyle = noopModifier;
export const labelsHidden = noopModifier;
export const layoutPriority = noopModifier;
export const lineLimit = noopModifier;
export const minimumScaleFactor = noopModifier;
export const padding = noopModifier;
export const pickerStyle = noopModifier;
export const presentationBackground = noopModifier;
export const progressViewStyle = noopModifier;
export const resizable = noopModifier;
export const tag = noopModifier;
export const tint = noopModifier;
export const widgetURL = noopModifier;
