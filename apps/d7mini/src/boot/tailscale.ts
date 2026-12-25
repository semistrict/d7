/** Joins Linux to the user's own tailnet. The client runs in the page, and only starts at boot. */
import type { RekernelTailscale, RekernelTailscaleState } from "@t3tools/contracts/rekernel";
import type {
  KernelHandle,
  TailscaleClient,
  TailscaleEvent,
  TailscaleSpec,
  TailscaleStatus,
} from "unkernel/web";
import { loadTailscale } from "unkernel/web";

import { Observable } from "./observable.ts";

const STORAGE_KEY = "rekernel_tailscale_v1";

/** Programs in Linux open their own TLS connections while this file exists, instead of using `/proxy/`. */
const DIRECT_TLS_FLAG = "/run/rekernel/direct_tls";

interface TailscaleConfig {
  enabled?: boolean;
  only?: boolean;
  exitNode?: string;
  hostname?: string;
  authKey?: string;
  controlURL?: string;
  controlPublicKey?: string;
  /** The node's keys, as the client last reported them. */
  state?: TailscaleSpec["state"];
}

function readConfig(): TailscaleConfig {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function updateConfig(change: (config: TailscaleConfig) => void): void {
  const config = readConfig();
  change(config);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
}

export class Tailscale {
  /** What Linux booted with; saved changes to these wait for the next boot. */
  readonly #booted = readConfig();
  readonly #restart: () => Promise<void>;
  readonly #state: Observable<RekernelTailscaleState>;
  #linux: Pick<KernelHandle, "exec" | "tailscale"> | null = null;
  #lastStatus: TailscaleStatus | null = null;
  #loadError: string | null = null;
  #directTls: Promise<void> = Promise.resolve();
  #directTlsOn = false;

  constructor(restart: () => Promise<void>) {
    this.#restart = restart;
    this.#state = new Observable(this.#snapshot());
  }

  /** The site's relay is off, so everything goes through the tailnet. */
  get tailscaleOnly(): boolean {
    return Boolean(this.#booted.enabled && this.#booted.only);
  }

  /** The node for `createKernel`, or null when Tailscale is off or its client did not load. */
  async load(): Promise<TailscaleSpec | null> {
    if (!this.#booted.enabled) return null;
    try {
      await loadTailscale();
    } catch (error) {
      this.#loadError = error instanceof Error ? error.message : String(error);
      this.#publish();
      return null;
    }
    const { hostname, state, authKey, exitNode, controlURL, controlPublicKey } = this.#booted;
    return {
      hostname: hostname || "d7mini",
      acceptRoutes: true,
      ...(state ? { state } : {}),
      ...(authKey && !state?.authorized ? { authKey } : {}),
      ...(exitNode ? { exitNode } : {}),
      ...(controlURL ? { controlURL } : {}),
      ...(controlPublicKey ? { controlPublicKey } : {}),
    };
  }

  readonly onEvent = (event: TailscaleEvent): void => {
    if (event.type === "state") {
      updateConfig((config) => {
        config.state = event.state;
        if (event.state.authorized) delete config.authKey;
      });
    } else if (event.type === "status") {
      this.#lastStatus = event.status;
    }
    this.#publish();
  };

  /** Resolves once Linux knows how to reach the network, so it must precede the first program. */
  async attach(linux: Pick<KernelHandle, "exec" | "tailscale">): Promise<void> {
    this.#linux = linux;
    this.#publish();
    await this.#directTls;
  }

  readonly bridge: RekernelTailscale = {
    getSnapshot: () => this.#state.get(),
    subscribe: (listener) => this.#state.subscribe(listener),
    setExitNode: (name) => {
      updateConfig((config) => {
        if (name === null) delete config.exitNode;
        else config.exitNode = name;
      });
      this.#linux?.tailscale?.setExitNode(name);
      this.#publish();
    },
    connect: async (settings) => {
      updateConfig((config) => {
        // A node key belongs to the server that accepted it.
        if ((config.controlURL ?? "") !== settings.controlUrl) delete config.state;
        config.enabled = true;
        config.only = settings.tailscaleOnly;
        config.controlURL = settings.controlUrl;
        config.controlPublicKey = settings.controlPublicKey;
        if (settings.authKey) config.authKey = settings.authKey;
        else delete config.authKey;
      });
      await this.#restart();
    },
    disconnect: async ({ signOut }) => {
      // Offline, the key cannot be expired, but it is still forgotten here.
      if (signOut) await this.#linux?.tailscale?.logout().catch(() => {});
      updateConfig((config) => {
        config.enabled = false;
        if (!signOut) return;
        delete config.state;
        delete config.authKey;
      });
      await this.#restart();
    },
  };

  #status(): TailscaleStatus | null {
    const client: TailscaleClient | undefined = this.#linux?.tailscale;
    return client?.status() ?? this.#lastStatus;
  }

  #snapshot(): RekernelTailscaleState {
    const config = readConfig();
    const status = this.#status();
    return {
      enabled: Boolean(this.#booted.enabled),
      connection: status?.state ?? "idle",
      signInUrl: status?.authURL ?? null,
      error: this.#loadError ?? status?.error ?? null,
      addresses: status?.addresses ?? [],
      exitNodes: (status?.exitNodes ?? []).map(({ name, online }) => ({
        name,
        online: online !== false,
      })),
      selectedExitNode: config.exitNode ?? null,
      exitNodeUsable: status?.exitNode?.usable ?? false,
      settings: {
        tailscaleOnly: Boolean(config.only),
        controlUrl: config.controlURL ?? "",
        controlPublicKey: config.controlPublicKey ?? "",
        signedIn: Boolean(config.state?.authorized),
      },
    };
  }

  #publish(): void {
    const next = this.#snapshot();
    // The client reports every packet counter; only changes the UI shows are worth a render.
    if (JSON.stringify(next) !== JSON.stringify(this.#state.get())) this.#state.set(next);
    this.#syncDirectTls();
  }

  #syncDirectTls(): void {
    const linux = this.#linux;
    const wanted = this.tailscaleOnly || Boolean(this.#status()?.exitNode);
    if (linux === null || wanted === this.#directTlsOn) return;
    this.#directTlsOn = wanted;
    const command = wanted
      ? `mkdir -p ${DIRECT_TLS_FLAG.slice(0, DIRECT_TLS_FLAG.lastIndexOf("/"))} && touch ${DIRECT_TLS_FLAG}`
      : `rm -f ${DIRECT_TLS_FLAG}`;
    this.#directTls = this.#directTls
      .then(() => linux.exec("/bin/sh", ["-c", command]))
      .then(
        () => {},
        (error: unknown) => console.error("Could not switch how Linux reaches the network", error),
      );
  }
}
