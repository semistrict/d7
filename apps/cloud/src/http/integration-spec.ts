const string = { type: "string" };
const link = {
  type: "object",
  required: ["id", "status"],
  properties: {
    id: string,
    status: { enum: ["pending", "active", "revoked", "expired"] },
    organizationId: string,
    notifications: { type: "boolean" },
    launches: { type: "boolean" },
    managementUrl: { type: "string", format: "uri" },
    approvalUrl: {
      type: "string",
      format: "uri",
      description: "Private one-use URL. Only returned on creation. Expires after ten minutes.",
    },
    confirmationCode: {
      type: "string",
      description:
        "Short confirmation code displayed in the originating Hotbed session and entered on the approval page.",
    },
  },
};
const receipt = {
  type: "object",
  required: ["id", "status"],
  properties: {
    id: string,
    status: {
      enum: ["queued", "accepted", "cancelled", "failed"],
      description:
        "Accepted means the machine acknowledged delivery. The agent may still be working.",
    },
    reason: string,
    validationRequired: {
      type: "boolean",
      description:
        "Recheck the source, then validate or cancel. Poll queued receipts until terminal.",
    },
    threadId: string,
    environmentId: string,
  },
};
const thread = {
  type: "object",
  required: ["id", "environmentId", "url"],
  properties: {
    id: string,
    environmentId: string,
    activeRunId: string,
    url: { type: "string", format: "uri" },
  },
};
const idempotency = {
  name: "Idempotency-Key",
  in: "header",
  required: true,
  schema: { type: "string", pattern: "^[!-~]{1,512}$" },
  description:
    "Unique per link. Replay the same request for its receipt. Different content returns 409.",
};
const text = { type: "string", description: "Nonblank text up to 65536 UTF-8 bytes." };
function noticeShape(wake: string, extra: Record<string, object> = {}) {
  const properties = {
    kind: { const: "notice" },
    mode: { const: "queue" },
    wake: { const: wake },
    text,
    ...extra,
  };
  return {
    type: "object",
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  };
}
const notice = {
  description:
    "Omit event for a review. Other events require notifications consent and a compatible desktop. Questions and interventions wait for idle. Agent changes require the same active run. Legacy memory notices are cancelled in favor of native Dockyard 7 Cloud memories.",
  oneOf: [
    noticeShape("always"),
    noticeShape("always", { event: { const: "agent_message" } }),
    noticeShape("idle", { event: { enum: ["question", "intervention"] } }),
    noticeShape("running", { event: { enum: ["memory", "agent"] }, runId: string }),
    noticeShape("always", {
      event: { const: "ci_failure" },
      expiresAt: {
        type: "integer",
        description: "Epoch milliseconds, at most five minutes ahead.",
      },
      pullRequest: {
        type: "object",
        additionalProperties: false,
        required: ["url", "headSha"],
        properties: {
          url: { type: "string", format: "uri" },
          headSha: { type: "string", pattern: "^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$" },
        },
      },
    }),
  ],
};
const launch = {
  type: "object",
  additionalProperties: false,
  required: ["threadId", "environmentId", "title", "text", "base"],
  properties: {
    threadId: string,
    environmentId: string,
    title: { type: "string", maxLength: 200 },
    text,
    base: { type: "string", maxLength: 200, description: "Branch to base the new worktree on." },
  },
};
const pathId = { name: "id", in: "path", required: true, schema: string };
const linkId = { name: "D7-Link-Id", in: "header", required: true, schema: string };
const address = [pathId, linkId, { name: "environmentId", in: "query", schema: string }];
function response(schema: object, status = 200) {
  return {
    [status]: { description: "Success", content: { "application/json": { schema } } },
    default: {
      description:
        "Invalid request, denied, missing or conflicting resource, or temporary service error",
      content: {
        "application/json": { schema: { type: "object", properties: { error: string } } },
      },
    },
  };
}

export function integrationSpec(resource: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Dockyard 7 integrations",
      version: "1.1.0",
      description:
        "Use a short-lived Bouncer workload proof for this API and the linked Hotbed organization. Notifications and failure watches require separate grants from the D7 administrator.",
    },
    servers: [{ url: resource }],
    components: { securitySchemes: { workload: { type: "http", scheme: "bearer" } } },
    security: [{ workload: [] }],
    paths: {
      "/workload": {
        get: {
          summary: "Verify the calling workload without creating a link",
          responses: response({
            type: "object",
            required: ["clientId", "organizationId"],
            properties: { clientId: string, organizationId: string },
          }),
        },
      },
      "/links": {
        post: { summary: "Request administrator consent", responses: response(link, 201) },
      },
      "/links/{id}": {
        parameters: [pathId],
        get: { summary: "Read consent status", responses: response(link) },
        delete: {
          summary: "Revoke consent and cancel waiting deliveries",
          responses: response(link),
        },
      },
      "/threads": {
        post: {
          summary: "Queue a failure-watch launch in a new worktree",
          description:
            "Requires launches consent. The named source thread supplies the project, model and permissions. Poll the receipt for the new thread and environment.",
          parameters: [linkId, idempotency],
          requestBody: { required: true, content: { "application/json": { schema: launch } } },
          responses: response(receipt, 202),
        },
      },
      "/threads/{id}": {
        parameters: address,
        get: { summary: "Resolve a synced thread and its D7 URL", responses: response(thread) },
      },
      "/threads/{id}/messages": {
        parameters: address,
        post: {
          summary: "Queue a notice even if the desktop is offline",
          parameters: [idempotency],
          requestBody: { required: true, content: { "application/json": { schema: notice } } },
          responses: response(receipt, 202),
        },
      },
      "/deliveries/{id}/validate": {
        parameters: [pathId, linkId],
        post: {
          summary: "Confirm that an answer, dismissal, failure or watch is still current",
          description:
            "Only when validationRequired is true. Recheck the source revision, suppression, watch or failing attempt and head before each confirmation. Authorizes dispatch for 30 seconds. Cancel stale deliveries instead.",
          responses: response(receipt),
        },
      },
      "/deliveries/{id}": {
        parameters: [pathId, linkId],
        get: { summary: "Read a delivery receipt", responses: response(receipt) },
        delete: {
          summary: "Cancel before dispatch. Returns 409 once the machine may have received it.",
          responses: response(receipt),
        },
      },
    },
  };
}
