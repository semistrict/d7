import {
  classifyBlockingRpcOperation,
  createBlockingOperationTracker,
  type BlockingOperationEntry,
  type BlockingRpcOperationKind,
  type EnvironmentRpcRequestObservation,
} from "@t3tools/client-runtime/rpc";

const blockingOperationTracker = createBlockingOperationTracker();
let nextOperationSequence = 0;

export function trackBlockingOperation(input: {
  readonly kind: BlockingRpcOperationKind;
  readonly environmentId?: string;
  readonly environmentLabel?: string;
}): () => void {
  nextOperationSequence += 1;
  return blockingOperationTracker.track({
    id: `op:${nextOperationSequence}`,
    kind: input.kind,
    environmentId: input.environmentId ?? "",
    environmentLabel: input.environmentLabel ?? "",
  });
}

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

export function subscribeBlockingOperations(
  listener: (operations: ReadonlyArray<BlockingOperationEntry>) => void,
): () => void {
  return blockingOperationTracker.subscribe(listener);
}

export function resetBlockingOperationsForTest(): void {
  blockingOperationTracker.reset();
}
