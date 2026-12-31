declare module "virtual:pi-rpc" {
  export function start(
    load: (name: string) => unknown,
    process: object,
    globals: object,
    global: object,
    fetch: typeof globalThis.fetch,
    console: object,
  ): void;
}
