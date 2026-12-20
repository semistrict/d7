import { bindings, defineConfig, defineContainer, exports as cfExports, triggers } from "cf/config";

const sandboxVmContainer = defineContainer({
  name: "dockyard7-vm",
  schedulingPolicy: "durable-object",
  images: {
    workspace: {
      dockerfile: "./Dockerfile",
    },
  },
});

const durablePiContainer = defineContainer({
  name: "dockyard7-pi-vm",
  schedulingPolicy: "durable-object",
  images: {
    workspace: {
      dockerfile: "./Dockerfile",
    },
  },
});

export default defineConfig((ctx) => {
  const isGiteaMode = ctx.mode === "gitea";
  return {
    worker: {
      name: "dockyard7",
      entrypoint: "./src/server.ts",
      compatibilityDate: "2026-11-25",
      compatibilityFlags: ["nodejs_compat"],
      domains: ["d7.semistrict.com"],
      triggers: [triggers.fetch({ pattern: "*.d7.semistrict.com/*", zone: "semistrict.com" })],
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/*", "!/assets/*", "!/mobile/assets/*"],
      },
      exports: {
        OrgRegistryDO: cfExports.durableObject({ storage: "sqlite" }),
        UserRegistryDO: cfExports.durableObject({ storage: "sqlite" }),
        MachineDO: cfExports.durableObject({ storage: "sqlite" }),
        UserProfileDO: cfExports.durableObject({ storage: "sqlite" }),
        OrgMemberDO: cfExports.durableObject({ storage: "sqlite" }),
        OrgDO: cfExports.durableObject({ storage: "sqlite" }),
        WorkspaceHubDO: cfExports.durableObject({ storage: "sqlite" }),
        SandboxVmDO: cfExports.durableObject(
          isGiteaMode
            ? { storage: "sqlite" }
            : { storage: "sqlite", container: sandboxVmContainer },
        ),
        DurablePiThreadDO: cfExports.durableObject(
          isGiteaMode
            ? { storage: "sqlite" }
            : { storage: "sqlite", container: durablePiContainer },
        ),
        DirectoryBackupGateway: cfExports.worker(),
      },
      env: {
        ASSETS: bindings.assets(),
        ...(isGiteaMode ? {} : { AI: bindings.ai({ dev: { remote: true } }) }),
        BACKUPS: bindings.r2({ name: "dockyard7-backups" }),

        ORG_REGISTRY_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "OrgRegistryDO",
        }),
        USER_REGISTRY_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "UserRegistryDO",
        }),
        MACHINE_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "MachineDO",
        }),
        USER_PROFILE_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "UserProfileDO",
        }),
        ORG_MEMBER_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "OrgMemberDO",
        }),
        ORG_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "OrgDO",
        }),
        WORKSPACE_HUB_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "WorkspaceHubDO",
        }),
        SANDBOX_VM_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "SandboxVmDO",
        }),
        DURABLE_PI_THREAD_DO: bindings.durableObject({
          worker: "dockyard7",
          exportName: "DurablePiThreadDO",
        }),

        // Non-secret defaults (Forge OAuth provider + GitHub App client ID)
        FORGE_PROVIDER: bindings.text(isGiteaMode ? "gitea" : "github"),
        GITHUB_CLIENT_ID: bindings.text("Ov23liOPPdhyrNeJiWyP"),
        APP_DISPLAY_NAME: bindings.text("dockyard 7"),
        BASE_DOMAIN: bindings.text(isGiteaMode ? "localhost" : "d7.semistrict.com"),
        PREVIEW_DOMAIN: bindings.text("preview.d7.semistrict.com"),
        SANDBOX_BACKEND: bindings.text("hotbed"),
        DEFAULT_NEW_ORG_BACKEND: bindings.text("durable-pi"),
        HOTBED_SYSTEM_ORGS: bindings.text("semistrict"),
        HOTBED_PROJECT: bindings.text("dockyard7"),
        HOTBED_ARCH: bindings.text("amd64"),

        // Required secrets (set in .dev.vars locally or `cf deploy --secrets-file`)
        SESSION_SECRET: bindings.secret(),
        CREDENTIAL_ENCRYPTION_KEY: bindings.secret(),
        GITHUB_CLIENT_SECRET: bindings.secret(),
        ...(isGiteaMode
          ? {
              GITEA_CLIENT_ID: bindings.secret(),
              GITEA_CLIENT_SECRET: bindings.secret(),
              GITEA_HOST: bindings.secret(),
            }
          : {}),
        DEV_ALLOW_LOCAL_LOGIN: bindings.secret(),
        HOTBED_URL: bindings.secret(),
        HOTBED_TOKEN: bindings.secret(),
        GEMINI_API_KEY: bindings.secret(),
        WAITLIST_ENABLED: bindings.secret(),
        WAITLIST_ALLOWED_LOGINS: bindings.secret(),
        WAITLIST_ALLOWED_DOMAINS: bindings.secret(),
        WAITLIST_DOMAIN_ORGS: bindings.secret(),
      },
      observability: {
        enabled: true,
      },
    },
    ...(isGiteaMode ? {} : { containers: [sandboxVmContainer, durablePiContainer] }),
  };
});
