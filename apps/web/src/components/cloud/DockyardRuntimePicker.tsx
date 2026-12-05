import { T, useGT } from "gt-react";
import { CloudIcon, CpuIcon, ServerIcon, ZapIcon } from "lucide-react";
import { use } from "react";
import { detachBrowserUnkernel } from "~/lib/browserUnkernelManager";
import { prewarmDockyardDraftThread, type DockyardOrgSandboxBackend } from "~/lib/dockyardApi";
import { setDraftRuntime, useDraftRuntime } from "~/lib/dockyardRuntimeStore";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { ComposerControl } from "../chat/ComposerControl";
import { useComposerMenuProps } from "../chat/composerEventScope";
import { useComposerMenuState } from "../chat/useComposerMenuState";
import { ComposerContextLabel } from "../ComposerContextLabel";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useDockyardContext } from "./DockyardOrgSwitcher";

export function DockyardRuntimeIcon({
  backend,
  className,
}: {
  readonly backend: DockyardOrgSandboxBackend;
  readonly className?: string;
}) {
  switch (backend) {
    case "browser-unkernel":
      return <CpuIcon aria-hidden="true" className={className} />;
    case "durable-pi":
      return <ZapIcon aria-hidden="true" className={className} />;
    case "cloudflare":
      return <CloudIcon aria-hidden="true" className={className} />;
    case "hotbed":
      return <ServerIcon aria-hidden="true" className={className} />;
  }
}

export function useDockyardRuntimeLabel(backend: DockyardOrgSandboxBackend): string {
  const gt = useGT();
  switch (backend) {
    case "browser-unkernel":
      return gt`Browser VM`;
    case "durable-pi":
      return gt`Durable Pi`;
    case "cloudflare":
      return gt`Cloudflare VM`;
    case "hotbed":
      return gt`Hotbed`;
  }
}

export function DockyardRuntimePicker({
  threadId,
  projectId,
}: {
  readonly threadId: string;
  readonly projectId: string | null;
}) {
  const context = useDockyardContext();
  const gt = useGT();
  const composerMenuProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(use(HiddenThreadContext));
  const selected = useDraftRuntime(threadId, context?.sandbox?.backend);

  if (!context) return null;

  const label =
    selected === "browser-unkernel"
      ? gt`Browser VM`
      : selected === "durable-pi"
        ? gt`Durable Pi`
        : selected === "cloudflare"
          ? gt`Cloudflare VM`
          : gt`Hotbed`;

  const options: ReadonlyArray<{
    readonly id: DockyardOrgSandboxBackend;
    readonly title: string;
    readonly description: string;
  }> = [
    {
      id: "browser-unkernel",
      title: gt`Browser VM`,
      description: gt`Linux + t3-server in this tab · ~5s warm restore`,
    },
    {
      id: "durable-pi",
      title: gt`Durable Pi`,
      description: gt`Instant edge shell with on-demand Linux`,
    },
    {
      id: "cloudflare",
      title: gt`Cloudflare VM`,
      description: gt`Dedicated per-thread cloud container`,
    },
    ...(context.sandbox?.hotbedUrl ||
    context.sandbox?.hasHotbedToken ||
    context.sandbox?.hotbedProject ||
    context.sandbox?.source === "system-allowlist" ||
    context.sandbox?.backend === "hotbed"
      ? [
          {
            id: "hotbed" as const,
            title: gt`Hotbed`,
            description: gt`Dedicated Firecracker / HVF microVM`,
          },
        ]
      : []),
  ];

  const handleSelect = (nextValue: string) => {
    if (
      nextValue !== "browser-unkernel" &&
      nextValue !== "durable-pi" &&
      nextValue !== "cloudflare" &&
      nextValue !== "hotbed"
    ) {
      return;
    }
    if (nextValue === selected) return;
    setDraftRuntime(threadId, nextValue);
    if (nextValue !== "browser-unkernel") {
      detachBrowserUnkernel();
    }
    if (projectId) {
      void prewarmDockyardDraftThread({
        threadId,
        projectId,
        backend: nextValue,
      });
    }
  };

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                size="xs"
                className="min-w-0 shrink-0"
                aria-label={gt`Runtime: ${{ label }}`}
                data-dockyard-runtime-picker={selected}
                data-composer-context-control
              />
            }
          />
        }
        label={<T>Thread runtime (bound permanently when created)</T>}
      >
        <DockyardRuntimeIcon backend={selected} className="size-3" />
        <ComposerContextLabel>{label}</ComposerContextLabel>
      </SharedTooltipTrigger>
      <MenuPopup side="top" align="end" className="w-64" {...composerMenuProps}>
        <MenuGroup>
          <MenuGroupLabel>
            <T>Thread runtime</T>
          </MenuGroupLabel>
          <MenuRadioGroup value={selected} onValueChange={handleSelect}>
            {options.map((option) => (
              <MenuRadioItem key={option.id} value={option.id}>
                <span className="flex min-w-0 items-start gap-2">
                  <DockyardRuntimeIcon backend={option.id} className="mt-0.5 size-3.5 shrink-0" />
                  <span className="flex min-w-0 flex-col">
                    <span className="text-xs font-medium">{option.title}</span>
                    <span className="text-2xs text-muted-foreground">{option.description}</span>
                  </span>
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
