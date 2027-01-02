import { DurableObject } from "cloudflare:workers";
import type { AppEnv } from "../env.ts";
import type { CloudMachineDO as Machine } from "./cloud-machine-do.ts";

// Workers looks up RPC methods on the prototype. Keep the full public surface checked
// against the implementation without loading the server and model SDKs at Worker startup.
export class CloudMachineDO extends DurableObject<AppEnv> implements Pick<Machine, keyof Machine> {
  #machine!: Machine;

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const { CloudMachineDO } = await import("./cloud-machine-do.ts");
      this.#machine = new CloudMachineDO(ctx, env);
    });
  }

  enroll(...args: Parameters<Machine["enroll"]>) {
    return this.#machine.enroll(...args);
  }

  describe(...args: Parameters<Machine["describe"]>) {
    return this.#machine.describe(...args);
  }

  linkedOwner(...args: Parameters<Machine["linkedOwner"]>) {
    return this.#machine.linkedOwner(...args);
  }

  linked(...args: Parameters<Machine["linked"]>) {
    return this.#machine.linked(...args);
  }

  history(...args: Parameters<Machine["history"]>) {
    return this.#machine.history(...args);
  }

  locate(...args: Parameters<Machine["locate"]>) {
    return this.#machine.locate(...args);
  }

  workstreamsChanged(...args: Parameters<Machine["workstreamsChanged"]>) {
    return this.#machine.workstreamsChanged(...args);
  }

  refreshWorkstreamThreads(...args: Parameters<Machine["refreshWorkstreamThreads"]>) {
    return this.#machine.refreshWorkstreamThreads(...args);
  }

  queueWorkstreamNotice(...args: Parameters<Machine["queueWorkstreamNotice"]>) {
    return this.#machine.queueWorkstreamNotice(...args);
  }

  recallWorkstreamNotice(...args: Parameters<Machine["recallWorkstreamNotice"]>) {
    return this.#machine.recallWorkstreamNotice(...args);
  }

  receiveThreadQuestion(...args: Parameters<Machine["receiveThreadQuestion"]>) {
    return this.#machine.receiveThreadQuestion(...args);
  }

  deliverThreadAnswer(...args: Parameters<Machine["deliverThreadAnswer"]>) {
    return this.#machine.deliverThreadAnswer(...args);
  }

  retireWorkstreamCoordinator(...args: Parameters<Machine["retireWorkstreamCoordinator"]>) {
    return this.#machine.retireWorkstreamCoordinator(...args);
  }

  settleWorkstreamThread(...args: Parameters<Machine["settleWorkstreamThread"]>) {
    return this.#machine.settleWorkstreamThread(...args);
  }

  startWorkstreamCoordinator(...args: Parameters<Machine["startWorkstreamCoordinator"]>) {
    return this.#machine.startWorkstreamCoordinator(...args);
  }

  issueCredential(...args: Parameters<Machine["issueCredential"]>) {
    return this.#machine.issueCredential(...args);
  }

  revoke(...args: Parameters<Machine["revoke"]>) {
    return this.#machine.revoke(...args);
  }

  override alarm(...args: Parameters<Machine["alarm"]>) {
    return this.#machine.alarm(...args);
  }

  dispatchCollaboratorPrompt(...args: Parameters<Machine["dispatchCollaboratorPrompt"]>) {
    return this.#machine.dispatchCollaboratorPrompt(...args);
  }

  cancelPrompt(...args: Parameters<Machine["cancelPrompt"]>) {
    return this.#machine.cancelPrompt(...args);
  }

  listThreadProjectBindings(...args: Parameters<Machine["listThreadProjectBindings"]>) {
    return this.#machine.listThreadProjectBindings(...args);
  }

  revokeCollabSessionSockets(...args: Parameters<Machine["revokeCollabSessionSockets"]>) {
    return this.#machine.revokeCollabSessionSockets(...args);
  }

  revokeCollabThreadAccess(...args: Parameters<Machine["revokeCollabThreadAccess"]>) {
    return this.#machine.revokeCollabThreadAccess(...args);
  }

  override webSocketMessage(...args: Parameters<Machine["webSocketMessage"]>) {
    return this.#machine.webSocketMessage(...args);
  }

  override webSocketClose(...args: Parameters<Machine["webSocketClose"]>) {
    return this.#machine.webSocketClose(...args);
  }

  override webSocketError(...args: Parameters<Machine["webSocketError"]>) {
    return this.#machine.webSocketError(...args);
  }

  override fetch(...args: Parameters<Machine["fetch"]>) {
    return this.#machine.fetch(...args);
  }
}
