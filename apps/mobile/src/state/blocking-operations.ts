import {
  classifyBlockingRpcOperation,
  createBlockingOperationTracker,
  type BlockingOperationEntry,
  type EnvironmentRpcRequestObservation,
} from "@t3tools/client-runtime/rpc";
import { useSyncExternalStore } from "react";

const blockingOperationTracker = createBlockingOperationTracker();

export function trackBlockingRpcRequest(
  requestId: string,
  observation: EnvironmentRpcRequestObservation,
): () => void {
  const kind = classifyBlockingRpcOperation(observation);
  if (kind === null) return () => {};
  return blockingOperationTracker.track({
    id: requestId,
    kind,
    environmentId: observation.environmentId,
    environmentLabel: observation.environmentLabel,
  });
}

export function useVisibleBlockingOperations(): ReadonlyArray<BlockingOperationEntry> {
  return useSyncExternalStore(
    blockingOperationTracker.subscribe,
    blockingOperationTracker.getVisible,
    blockingOperationTracker.getVisible,
  );
}
