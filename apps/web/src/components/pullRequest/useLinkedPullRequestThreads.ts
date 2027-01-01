import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { normalizeThreadPullRequestKey } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { useState } from "react";

import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useHiddenThreadKeys,
} from "~/state/entities";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

export function useLinkedPullRequestThreads(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  url: string,
  enabled = true,
) {
  const parsed = sourceControlClients.parseChangeRequestUrl(url)?.link ?? null;
  const hiddenKeys = useHiddenThreadKeys();
  const hidingAnywhere = useAnyEnvironmentHiding();
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const relations = useEnvironmentQuery(
    enabled
      ? pullRequestEnvironment.linkedThreads({
          environmentId,
          input:
            parsed === null
              ? reference
              : { ...reference, ...normalizeThreadPullRequestKey(parsed) },
        })
      : null,
  );
  // Retain the last count while refresh temporarily clears query data.
  const [lastRelations, setLastRelations] = useState(relations.data);
  if (relations.data !== null && relations.data !== lastRelations) {
    setLastRelations(relations.data);
  }
  const linkedThreads = visibleLinkedThreads(
    enabled ? ((relations.data ?? lastRelations)?.threads ?? []) : [],
    environmentId,
    loadedThreadRefs,
    hiddenKeys,
    hidingAnywhere,
  );
  return {
    linkedThreads,
    relationsKnown: (relations.data ?? lastRelations) !== null,
    error: relations.error,
    hidingAnywhere,
  };
}
