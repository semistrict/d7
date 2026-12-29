import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestRef, PullRequestStack } from "@t3tools/contracts/pullRequest";
import { CheckIcon } from "lucide-react";
import { MenuItem, MenuGroupLabel } from "../ui/menu";
import { PullRequestOpenThreadButton } from "./PullRequestOpenThreadButton";
import { PullRequestStackLayerContent } from "./PullRequestStackLayerContent";

export function PullRequestStackLayers({
  stack,
  reference,
  environmentId,
  excludeThreadId,
  onSelect,
  pending = false,
}: {
  stack: PullRequestStack;
  reference: PullRequestRef;
  environmentId?: EnvironmentId | undefined;
  excludeThreadId?: string | null | undefined;
  onSelect?: ((reference: PullRequestRef) => void) | undefined;
  pending?: boolean;
}) {
  return (
    <div className="max-h-80 overflow-y-auto">
      {stack.layers.toReversed().map((layer) => {
        return (
          <div key={layer.number} className="flex items-center gap-1 pr-1">
            <MenuItem
              className="min-w-0 flex-1"
              onClick={() => {
                onSelect?.({ ...reference, number: layer.number });
              }}
              disabled={!onSelect || pending}
              aria-current={layer.number === reference.number ? "true" : undefined}
            >
              <PullRequestStackLayerContent layer={layer} />
              {layer.number === reference.number ? (
                <CheckIcon aria-hidden className="size-3.5" />
              ) : null}
            </MenuItem>
            <PullRequestOpenThreadButton
              target={{
                host: reference.host,
                repository: reference.repository,
                number: layer.number,
                environmentId,
              }}
              excludeThreadId={excludeThreadId}
              stopPropagation
            />
          </div>
        );
      })}
      <MenuGroupLabel>↳ {stack.base}</MenuGroupLabel>
    </div>
  );
}
