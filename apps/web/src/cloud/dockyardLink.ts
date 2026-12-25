import { type CloudLinkTarget, connectRequest } from "@t3tools/client-runtime/cloud-link";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { DockyardLinkAction } from "@t3tools/contracts/environmentHttp";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";

export const dockyardLink = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:cloud:dockyard-link",
  scheduler: createAtomCommandScheduler(),
  concurrency: {
    mode: "serial",
    key: (input: { readonly target: CloudLinkTarget }) => input.target.environmentId,
  },
  execute: (input: { readonly target: CloudLinkTarget; readonly action: DockyardLinkAction }) =>
    connectRequest(
      input.target,
      {
        method: "POST",
        url: (urls) => urls.dockyardLink(),
        request: ({ client, headers }) =>
          client.dockyardLink({ headers, payload: { action: input.action } }),
      },
      {
        message: msg("Could not read environment cloud link state."),
        withDetail: ({ detail }: { detail: string }) =>
          msg`Could not read environment cloud link state: ${{ detail }}`,
      },
    ),
});
