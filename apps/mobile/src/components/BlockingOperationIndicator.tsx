import { describeBlockingOperations } from "@t3tools/client-runtime/rpc";
import { useMessages } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useVisibleBlockingOperations } from "../state/blocking-operations";
import { Toast } from "./ui/Toast";

export function BlockingOperationIndicator() {
  const operations = useVisibleBlockingOperations();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const summary = describeBlockingOperations(operations, messages);
  if (summary === null) return null;

  return (
    <View
      pointerEvents="none"
      className="absolute inset-x-4 z-50"
      style={{ top: Math.max(insets.top, 8) + 8 }}
    >
      <Toast
        busy
        singleLine
        message={summary.title}
        {...(summary.description === null ? {} : { description: summary.description })}
      />
    </View>
  );
}
