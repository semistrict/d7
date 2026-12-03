import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";

import { isDockyardCloud } from "../cloud/publicConfig";
import { useDockyardContext } from "../components/cloud/DockyardOrgSwitcher";
import { DockyardProviderConnectPanel } from "../components/cloud/DockyardProviderConnectPanel";
import { Badge } from "../components/ui/badge";
import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";

function DockyardCloudProvidersSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const dockyardContext = useDockyardContext();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const claude = dockyardContext?.providers?.find((p) => p.driver === "claudeAgent") ?? null;
  const codex = dockyardContext?.providers?.find((p) => p.driver === "codex") ?? null;
  const antigravity = dockyardContext?.providers?.find((p) => p.driver === "antigravity") ?? null;
  const onChanged = () => {
    void refreshProviders({ environmentId, input: { refreshModels: true, reloadSecrets: true } });
  };

  return (
    <SettingsPageContainer className="gap-6">
      <div>
        <h1 className="text-lg font-semibold text-foreground">
          <T>Cloud agents</T>
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          <T>
            Connect Claude, Codex, or Google Antigravity, or run OpenCode immediately with built-in
            Cloudflare Workers AI.
          </T>
        </p>
      </div>
      <section className="rounded-sm border border-border bg-card p-5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            <T>OpenCode (Workers AI)</T>
          </h2>
          <Badge variant="success" size="sm">
            <T>Built-in</T>
          </Badge>
        </div>
        <p className="text-xs text-muted-foreground">
          <T>
            Powered by Cloudflare Workers AI (GLM 4.7 Flash, GLM 5.3, DeepSeek V4.1, Qwen 3.8,
            GPT-OSS 120B). Ready out of the box with no API key required.
          </T>
        </p>
      </section>
      <section className="rounded-sm border border-border bg-card p-5">
        <h2 className="mb-3 text-sm font-semibold text-foreground">{"Claude Code"}</h2>
        <DockyardProviderConnectPanel
          driver="claudeAgent"
          connectedProvider={claude}
          onChanged={onChanged}
        />
      </section>
      <section className="rounded-sm border border-border bg-card p-5">
        <h2 className="mb-3 text-sm font-semibold text-foreground">{"Codex"}</h2>
        <DockyardProviderConnectPanel
          driver="codex"
          connectedProvider={codex}
          onChanged={onChanged}
        />
      </section>
      <section className="rounded-sm border border-border bg-card p-5">
        <h2 className="mb-3 text-sm font-semibold text-foreground">{"Antigravity"}</h2>
        <DockyardProviderConnectPanel
          driver="antigravity"
          connectedProvider={antigravity}
          onChanged={onChanged}
        />
      </section>
    </SettingsPageContainer>
  );
}

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to set up its providers.`
          : gt`Connect an environment to set up its providers.`}
      </p>
    );
  }
  if (isDockyardCloud()) {
    return <DockyardCloudProvidersSettings environmentId={environment.environmentId} />;
  }
  return (
    <ProviderSettingsPanel
      environmentId={environment.environmentId}
      {...(target.instanceId ? { instanceId: target.instanceId } : {})}
      projectIds={
        scope.kind === "project" || scope.kind === "checkout"
          ? scope.members
              .filter((member) => member.environmentId === environment.environmentId)
              .map((member) => member.id)
          : []
      }
      scoped
    />
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId; instanceId?: ProviderInstanceId | undefined } => {
    const environmentId = Option.getOrUndefined(decodeEnvironmentId(raw.environmentId));
    return {
      ...(environmentId ? { environmentId } : {}),
      // An explicit undefined stops an invalid raw id from surviving the router's search merge.
      instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
    };
  },
  component: SettingsProvidersRoute,
});
