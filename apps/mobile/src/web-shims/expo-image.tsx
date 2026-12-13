import {
  Image as RNImage,
  type ImageProps as RNImageProps,
  type ImageSourcePropType,
} from "react-native";

export type ImageSource =
  | ImageSourcePropType
  | string
  | { uri?: string; headers?: Record<string, string> };

export interface ExpoImageProps extends Omit<RNImageProps, "source" | "resizeMode"> {
  source?: ImageSource | ReadonlyArray<ImageSource> | null;
  contentFit?: "cover" | "contain" | "fill" | "none" | "scale-down";
  contentPosition?: unknown;
  transition?: unknown;
  cachePolicy?: string;
  placeholder?: unknown;
  priority?: string;
  recyclingKey?: string | null;
  tintColor?: string;
}

function normalizeSource(source: ExpoImageProps["source"]): ImageSourcePropType | undefined {
  if (!source) return undefined;
  if (Array.isArray(source)) return normalizeSource(source[0]);
  if (typeof source === "string") return { uri: source };
  return source as ImageSourcePropType;
}

function mapResizeMode(contentFit: ExpoImageProps["contentFit"]): RNImageProps["resizeMode"] {
  switch (contentFit) {
    case "contain":
    case "scale-down":
      return "contain";
    case "fill":
      return "stretch";
    case "none":
      return "center";
    default:
      return "cover";
  }
}

export function Image({
  source,
  contentFit,
  contentPosition: _contentPosition,
  transition: _transition,
  cachePolicy: _cachePolicy,
  placeholder: _placeholder,
  priority: _priority,
  recyclingKey: _recyclingKey,
  tintColor,
  style,
  ...props
}: ExpoImageProps) {
  const normalized = normalizeSource(source);
  if (!normalized) return null;
  return (
    <RNImage
      {...props}
      source={normalized}
      resizeMode={mapResizeMode(contentFit)}
      style={[style, tintColor ? { tintColor } : undefined]}
    />
  );
}

Image.prefetch = async () => true;
Image.clearDiskCache = async () => true;
Image.clearMemoryCache = async () => true;
