const string = { type: "string" };
const link = {
  type: "object",
  required: ["id", "status"],
  properties: {
    id: string,
    status: { enum: ["pending", "active", "revoked", "expired"] },
    organizationId: string,
    approvalUrl: {
      type: "string",
      format: "uri",
      description: "Private one-use URL. Only returned on creation. Expires after ten minutes.",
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
  },
};
const thread = {
  type: "object",
  required: ["id", "environmentId", "url"],
  properties: { id: string, environmentId: string, url: { type: "string", format: "uri" } },
};
const notice = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "mode", "wake", "text"],
  properties: {
    kind: { const: "notice" },
    mode: { const: "queue" },
    wake: { const: "always" },
    text: { type: "string", description: "Nonblank review feedback, up to 65536 UTF-8 bytes." },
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
      version: "1.0.0",
      description:
        "Use a short-lived Bouncer workload proof for this API and the linked Hotbed organization. Only approved organizations can send reviews.",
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
      "/threads/{id}": {
        parameters: address,
        get: { summary: "Resolve a synced thread and its D7 URL", responses: response(thread) },
      },
      "/threads/{id}/messages": {
        parameters: address,
        post: {
          summary: "Queue a review even if the desktop is offline",
          parameters: [
            {
              name: "Idempotency-Key",
              in: "header",
              required: true,
              schema: { type: "string", pattern: "^[!-~]{1,512}$" },
              description:
                "Unique per link. Replay the same request for its receipt. Different content returns 409.",
            },
          ],
          requestBody: { required: true, content: { "application/json": { schema: notice } } },
          responses: response(receipt, 202),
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
