import { buildPersistentAgentAvatar } from "@t3tools/shared/persistentAgentAvatar";
import { useId } from "react";
import { View } from "react-native";
import Svg, {
  Circle,
  Defs,
  Ellipse,
  LinearGradient,
  Path,
  Polygon,
  Rect,
  Stop,
} from "react-native-svg";

export function PersistentAgentAvatar(props: { readonly seed: string; readonly size?: number }) {
  const size = props.size ?? 18;
  const spec = buildPersistentAgentAvatar(props.seed);
  const gradientId = useId();
  const gradientCoords =
    spec.bgAngle === "vert"
      ? { x1: "0%", y1: "0%", x2: "0%", y2: "100%" }
      : spec.bgAngle === "horiz"
        ? { x1: "0%", y1: "0%", x2: "100%", y2: "0%" }
        : { x1: "0%", y1: "0%", x2: "100%", y2: "100%" };

  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: Math.max(4, Math.round(size * 0.25)),
        overflow: "hidden",
      }}
    >
      <Svg width={size} height={size} viewBox={spec.viewBox}>
        <Defs>
          <LinearGradient id={gradientId} {...gradientCoords}>
            <Stop offset="0%" stopColor={spec.bgStart} />
            <Stop offset="100%" stopColor={spec.bgEnd} />
          </LinearGradient>
        </Defs>
        <Rect x={0} y={0} width={32} height={32} fill={`url(#${gradientId})`} />
        {spec.shapes.map((shape) => {
          switch (shape.kind) {
            case "rect":
              return (
                <Rect
                  key={shape.id}
                  x={shape.x}
                  y={shape.y}
                  width={shape.width}
                  height={shape.height}
                  rx={shape.rx}
                  fill={shape.fill}
                  stroke={shape.stroke}
                  strokeWidth={shape.strokeWidth}
                  opacity={shape.opacity}
                />
              );
            case "circle":
              return (
                <Circle
                  key={shape.id}
                  cx={shape.cx}
                  cy={shape.cy}
                  r={shape.r}
                  fill={shape.fill}
                  stroke={shape.stroke}
                  strokeWidth={shape.strokeWidth}
                  opacity={shape.opacity}
                />
              );
            case "ellipse":
              return (
                <Ellipse
                  key={shape.id}
                  cx={shape.cx}
                  cy={shape.cy}
                  rx={shape.rx}
                  ry={shape.ry}
                  fill={shape.fill}
                  stroke={shape.stroke}
                  strokeWidth={shape.strokeWidth}
                  opacity={shape.opacity}
                />
              );
            case "path":
              return (
                <Path
                  key={shape.id}
                  d={shape.d}
                  fill={shape.fill ?? "none"}
                  stroke={shape.stroke}
                  strokeWidth={shape.strokeWidth}
                  strokeLinecap={shape.strokeLinecap}
                  strokeLinejoin={shape.strokeLinejoin}
                  opacity={shape.opacity}
                />
              );
            case "polygon":
              return (
                <Polygon
                  key={shape.id}
                  points={shape.points}
                  fill={shape.fill}
                  stroke={shape.stroke}
                  strokeWidth={shape.strokeWidth}
                  opacity={shape.opacity}
                />
              );
          }
        })}
      </Svg>
    </View>
  );
}
