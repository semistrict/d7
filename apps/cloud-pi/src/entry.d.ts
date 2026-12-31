declare module "virtual:pi-rpc" {
  export function start(
    load: (name: string) => unknown,
    process: object,
    globals: object,
    global: object,
    fetch: typeof globalThis.fetch,
    console: object,
  ): Pick<
    typeof import("@earendil-works/pi-coding-agent"),
    | "main"
    | "createAgentSession"
    | "SessionManager"
    | "SettingsManager"
    | "DefaultResourceLoader"
    | "ModelRuntime"
  > &
    Pick<typeof import("@earendil-works/pi-ai"), "createAssistantMessageEventStream">;
}
