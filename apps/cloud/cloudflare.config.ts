import { bindings, defineConfig, exports as cfExports, triggers } from "cf/config";

export default defineConfig((ctx) => {
  const isGiteaMode = ctx.mode === "gitea";
  return {
    worker: {
      name: "dockyard7",
      entrypoint: "./src/server.ts",
      compatibilityDate: "2026-11-25",
      // The signal that cancels a command in the Linux guest goes over RPC.
      compatibilityFlags: ["nodejs_compat", "enable_abortsignal_rpc"],
      domains: ["d7.semistrict.com"],
      triggers: [triggers.fetch({ pattern: "*.d7.semistrict.com/*", zone: "semistrict.com" })],
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/*", "!/assets/*", "!/mobile/assets/*"],
      },
      exports: {
        OrgRegistryDO: cfExports.durableObject({ storage: "sqlite" }),
        UserRegistryDO: cfExports.durableObject({ storage: "sqlite" }),
        IntegrationDO: cfExports.durableObject({ storage: "sqlite" }),
        MachineDO: cfExports.durableObject({ storage: "sqlite" }),
        CloudMachineDO: cfExports.durableObject({ storage: "sqlite" }),
        HostDO: cfExports.durableObject({ storage: "sqlite" }),
        ShellDO: cfExports.durableObject({ storage: "sqlite" }),
        ThreadDO: cfExports.durableObject({ storage: "sqlite" }),
        UserProfileDO: cfExports.durableObject({ storage: "sqlite" }),
        OrgDO: cfExports.durableObject({ storage: "sqlite" }),
        // Tombstones for removed cloud sandbox & hub Durable Objects.
        OrgMemberDO: cfExports.durableObject({ state: "deleted" }),
        WorkspaceHubDO: cfExports.durableObject({ state: "deleted" }),
        SandboxVmDO: cfExports.durableObject({ state: "deleted" }),
        DurablePiThreadDO: cfExports.durableObject({ state: "deleted" }),
      },
      env: {
        ASSETS: bindings.assets(),
        LOADER: bindings.workerLoader(),
        ...(isGiteaMode
          ? {}
          : {
              AI: bindings.ai({ dev: { remote: true } }),
              BROWSER: bindings.browser({ dev: { remote: true } }),
            }),

        ORG_REGISTRY_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "OrgRegistryDO",
        }),
        USER_REGISTRY_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "UserRegistryDO",
        }),
        INTEGRATION_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "IntegrationDO",
        }),
        MACHINE_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "MachineDO",
        }),
        CLOUD_MACHINE_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "CloudMachineDO",
        }),
        HOST_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "HostDO",
        }),
        SHELL_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "ShellDO",
        }),
        THREAD_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "ThreadDO",
        }),
        LINUX_VM_DO: bindings.durableObject({
          worker: "dockyard7-vm",
          exportName: "LinuxVmDO",
        }),
        WORKSPACE_DISK: bindings.r2({ name: "d7-cloud-do-disks" }),
        USER_PROFILE_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "UserProfileDO",
        }),
        ORG_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "OrgDO",
        }),

        // Non-secret defaults (Forge OAuth provider, GitHub App client ID, and new-user signup policy)
        FORGE_PROVIDER: bindings.text(isGiteaMode ? "gitea" : "github"),
        GITHUB_CLIENT_ID: bindings.text("Ov23liOPPdhyrNeJiWyP"),
        APP_DISPLAY_NAME: bindings.text("dockyard 7"),
        BASE_DOMAIN: bindings.text(isGiteaMode ? "localhost" : "d7.semistrict.com"),
        WAITLIST_ENABLED: bindings.text(isGiteaMode ? "false" : "true"),
        WAITLIST_ALLOWED_LOGINS: bindings.text(isGiteaMode ? "" : "semistrict"),
        WAITLIST_ALLOWED_DOMAINS: bindings.text(isGiteaMode ? "" : "langchain.dev"),

        // Required secrets (set in .dev.vars locally or `cf deploy --secrets-file`).
        // Optional runtime secrets (ANTHROPIC_API_KEY, GEMINI_API_KEY, CLADEFS_MASTER_KEY,
        // HOTBED_URL, HOTBED_TOKEN) are read from env when configured on the Worker.
        SESSION_SECRET: bindings.secret(),
        CREDENTIAL_ENCRYPTION_KEY: bindings.secret(),
        GITHUB_CLIENT_SECRET: bindings.secret(),
        OPENAI_API_KEY: bindings.secret(),
        ...(isGiteaMode
          ? {
              GITEA_CLIENT_ID: bindings.secret(),
              GITEA_CLIENT_SECRET: bindings.secret(),
              GITEA_HOST: bindings.secret(),
            }
          : {}),
        DEV_ALLOW_LOCAL_LOGIN: bindings.secret(),
        WAITLIST_DOMAIN_ORGS: bindings.secret(),
      },
      observability: {
        enabled: true,
      },
    },
  };
});
