import type { RekernelSetup } from "@t3tools/contracts/rekernel";
import { T, useGT } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import { useTailscaleDraft } from "../rekernel/tailscaleDraft";
import { HeadscaleInputs, TailscaleAuthKeyInput, TailscaleOnlySwitch } from "./TailscaleInputs";
import { Button } from "./ui/button";
import { Radio, RadioGroup } from "./ui/radio-group";
import { StandalonePage, StandalonePageHeader } from "./ui/standalone-page";

type Network = "relay" | "tailscale";

function NetworkOption({
  value,
  title,
  description,
}: {
  readonly value: Network;
  readonly title: string;
  readonly description: string;
}) {
  const id = useId();
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm font-medium has-data-checked:border-primary has-data-checked:bg-primary/5">
      <Radio value={value} aria-labelledby={`${id}-title`} aria-describedby={`${id}-text`} />
      <span className="space-y-1">
        <span id={`${id}-title`} className="block">
          {title}
        </span>
        <span id={`${id}-text`} className="block text-xs font-normal text-muted-foreground">
          {description}
        </span>
      </span>
    </label>
  );
}

function Field({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="space-y-1">
        <p className="text-sm font-medium">{title}</p>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="shrink-0 sm:max-w-48">{children}</div>
    </div>
  );
}

/** Asked before Linux first starts, because changing its network later restarts it. */
export function NetworkSetup({ onStart }: { readonly onStart: RekernelSetup["start"] }) {
  const gt = useGT();
  const [network, setNetwork] = useState<Network>("relay");
  const form = useTailscaleDraft();
  const usesTailscale = network === "tailscale";
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Choose how Linux connects`}
        description={gt`Dockyard 7 runs on a small Linux computer inside this browser. Changing its network later restarts it.`}
      />
      <form
        className="mt-6 space-y-6"
        onSubmit={(event) => {
          event.preventDefault();
          onStart(usesTailscale ? form.settings : null);
        }}
      >
        <RadioGroup
          aria-label={gt`Choose how Linux connects`}
          value={network}
          onValueChange={setNetwork}
        >
          <NetworkOption
            value="relay"
            title={gt`This site's relay`}
            description={gt`Works right away. Internet traffic from Linux passes through this site.`}
          />
          <NetworkOption
            value="tailscale"
            title={gt`Tailscale`}
            description={gt`Linux joins your own network. You can sign in and choose an exit node once it has started.`}
          />
        </RadioGroup>
        {usesTailscale ? (
          <div className="space-y-5">
            <Field
              title={gt`Use only Tailscale`}
              description={gt`Never use this site's relay. Without an exit node, Linux can only reach your own network.`}
            >
              <TailscaleOnlySwitch form={form} />
            </Field>
            <Field
              title={gt`Auth key`}
              description={gt`Optional. Signs in without opening a browser page, and is deleted after use.`}
            >
              <TailscaleAuthKeyInput form={form} />
            </Field>
            <Field
              title={gt`Headscale server`}
              description={
                form.controlUrlValid
                  ? gt`Optional. The address of your own control server, and its public key if it does not publish one.`
                  : gt`Enter a full address, such as https://headscale.example.com.`
              }
            >
              <HeadscaleInputs form={form} />
            </Field>
          </div>
        ) : null}
        <div className="flex justify-end">
          <Button type="submit" disabled={usesTailscale && !form.controlUrlValid}>
            <T>Start Linux</T>
          </Button>
        </div>
      </form>
    </StandalonePage>
  );
}
