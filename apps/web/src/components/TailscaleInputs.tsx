import { useGT } from "gt-react";

import type { TailscaleDraft } from "../rekernel/tailscaleDraft";
import { SecretInput } from "./settings/SecretInput";
import { Input } from "./ui/input";
import { Switch } from "./ui/switch";

interface Props {
  readonly form: TailscaleDraft;
}

export function TailscaleOnlySwitch({ form }: Props) {
  const gt = useGT();
  return (
    <Switch
      aria-label={gt`Use only Tailscale`}
      checked={form.draft.tailscaleOnly}
      onCheckedChange={(tailscaleOnly) => form.update({ tailscaleOnly })}
    />
  );
}

export function TailscaleAuthKeyInput({ form }: Props) {
  const gt = useGT();
  return (
    <SecretInput
      aria-label={gt`Auth key`}
      placeholder="tskey-auth-…"
      value={form.draft.authKey}
      onChange={(event) => form.update({ authKey: event.target.value })}
    />
  );
}

export function HeadscaleInputs({ form }: Props) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-2">
      <Input
        aria-label={gt`Headscale server`}
        aria-invalid={!form.controlUrlValid}
        dir="ltr"
        spellCheck={false}
        placeholder="https://…"
        value={form.draft.controlUrl}
        onChange={(event) => form.update({ controlUrl: event.target.value })}
      />
      <Input
        aria-label={gt`Headscale public key`}
        dir="ltr"
        spellCheck={false}
        placeholder="mkey:…"
        value={form.draft.controlPublicKey}
        onChange={(event) => form.update({ controlPublicKey: event.target.value })}
      />
    </div>
  );
}
