import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as DockyardLink from "./DockyardLink.ts";

export const CallingThread = Context.Reference<string | undefined>(
  "t3/cloud/DockyardApi/CallingThread",
  { defaultValue: () => undefined },
);

export const CallingLocalProject = Context.Reference<string | undefined>(
  "t3/cloud/DockyardApi/CallingLocalProject",
  { defaultValue: () => undefined },
);

const DOCKYARD_HTTP_TIMEOUT = Duration.seconds(30);

type DockyardMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type DockyardJsonObject = Record<string, unknown>;

const decodeJsonUnknownOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeJsonObjectEffect = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function extractErrorMessage(bodyText: string, status: number): string {
  const trimmed = bodyText.trim();
  if (trimmed.length > 0) {
    const decoded = decodeJsonUnknownOption(trimmed);
    if (Option.isSome(decoded) && Predicate.isObject(decoded.value)) {
      const record = decoded.value as Record<string, unknown>;
      const errorField = record.error;
      if (typeof errorField === "string" && errorField.trim().length > 0) {
        return errorField.trim();
      }
      const messageField = record.message;
      if (typeof messageField === "string" && messageField.trim().length > 0) {
        return messageField.trim();
      }
    } else if (Option.isNone(decoded)) {
      return trimmed.slice(0, 300);
    }
  }
  return `D7 request failed with HTTP ${status}.`;
}

function httpStatusToMcpCode(status: number): OrchestratorMcpFailure["code"] {
  if (status === 400) return "invalid_request";
  if (status === 401 || status === 403) return "capability_denied";
  return "orchestration_error";
}

function decodeJsonObject(
  bodyText: string,
): Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure> {
  if (bodyText.trim().length === 0) return Effect.succeed({});
  return decodeJsonObjectEffect(bodyText).pipe(
    Effect.tapError((cause) => Effect.logWarning("D7 returned invalid JSON response", { cause })),
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "D7 returned an invalid JSON response.",
        }),
    ),
  );
}

/** The JSON object in a reply, or the refusal it carries. */
export const parseReply = (reply: {
  readonly status: number;
  readonly text: string;
}): Effect.Effect<DockyardJsonObject, OrchestratorMcpFailure> =>
  reply.status < 200 || reply.status >= 300
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: httpStatusToMcpCode(reply.status),
          message: extractErrorMessage(reply.text, reply.status),
        }),
      )
    : decodeJsonObject(reply.text);

/** Calls Dockyard 7 as the account this machine is linked to. */
export const makeDockyardApi = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const dockyardLink = yield* Effect.serviceOption(DockyardLink.DockyardLink);

  const credentials = Option.isNone(dockyardLink)
    ? Effect.succeed<DockyardLink.DockyardMachineCredentials | null>(null)
    : dockyardLink.value.credentials.pipe(Effect.orElseSucceed(() => null));

  /** Any answer Dockyard 7 gives, refusals included, for callers that act on the reason. */
  const request = Effect.fn("DockyardApi.request")(function* (
    method: DockyardMethod,
    pathnameAndQuery: string,
    body?: unknown,
    extraHeaders?: Readonly<Record<string, string>>,
  ) {
    const creds = yield* credentials;
    if (creds === null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "This machine is not linked to D7.",
      });
    }
    const threadId = yield* CallingThread;
    const localProjectId = yield* CallingLocalProject;
    const url = `${creds.origin}${pathnameAndQuery}`;
    const baseRequest = HttpClientRequest.make(method)(url).pipe(
      HttpClientRequest.setHeaders({
        Authorization: `D7-Machine ${creds.key}`,
        "X-D7-Environment-Id": creds.environmentId,
        ...(threadId ? { "X-D7-Thread-Id": threadId } : {}),
        ...(localProjectId ? { "X-D7-Local-Project-Id": localProjectId } : {}),
        ...extraHeaders,
        Origin: creds.origin,
        Accept: "application/json",
      }),
    );
    const response = yield* http
      .execute(
        body === undefined ? baseRequest : HttpClientRequest.bodyJsonUnsafe(baseRequest, body),
      )
      .pipe(
        Effect.timeout(DOCKYARD_HTTP_TIMEOUT),
        Effect.tapError((cause) =>
          Effect.logWarning("D7 request failed", {
            method,
            pathname: pathnameAndQuery.split("?", 1)[0],
            cause,
          }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Failed to reach D7.",
            }),
        ),
      );
    const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    return { status: response.status, text, headers: response.headers };
  });

  const requestJson = Effect.fn("DockyardApi.requestJson")(function* (
    method: DockyardMethod,
    pathnameAndQuery: string,
    body?: unknown,
  ) {
    return yield* parseReply(yield* request(method, pathnameAndQuery, body));
  });

  const requestJsonWithHeaders = Effect.fn("DockyardApi.requestJsonWithHeaders")(function* (
    method: DockyardMethod,
    pathnameAndQuery: string,
    body?: unknown,
  ) {
    const reply = yield* request(method, pathnameAndQuery, body);
    const data = yield* parseReply(reply);
    return { data, headers: reply.headers };
  });

  return { credentials, request, requestJson, requestJsonWithHeaders };
});
