import { useMemo } from "react";
import { View, type ViewProps } from "react-native";

export type CameraType = "front" | "back";

export const Camera = {
  getCameraPermissionsAsync: async () => ({ granted: false, status: "denied", canAskAgain: false }),
  requestCameraPermissionsAsync: async () => ({
    granted: false,
    status: "denied",
    canAskAgain: false,
  }),
};

export function useCameraPermissions() {
  return useMemo(
    () =>
      [
        { granted: false, status: "denied", canAskAgain: false },
        async () => ({ granted: false, status: "denied", canAskAgain: false }),
      ] as const,
    [],
  );
}

export function CameraView({ children, ...props }: ViewProps & Record<string, unknown>) {
  return <View {...props}>{children}</View>;
}
