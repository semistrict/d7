/** The rekernel project's own demo page boots from this Worker's images and relay. */
const MIRROR_ORIGIN = "https://semistrict.github.io";

/** What Linux may reach through this site: Dockyard 7, model providers, code hosts, and registries. */
const ALLOWED_DOMAINS = [
  "d7.semistrict.com",
  "openai.com",
  "chatgpt.com",
  "oaiusercontent.com",
  "anthropic.com",
  "claude.ai",
  "googleapis.com",
  "openrouter.ai",
  "opencode.ai",
  "models.dev",
  "github.com",
  "githubusercontent.com",
  "pypi.org",
  "pythonhosted.org",
  "npmjs.org",
];

export function isAllowedOrigin(origin: string | null, url: URL): boolean {
  return origin === url.origin || origin === MIRROR_ORIGIN;
}

/** The relay and proxy would be an open proxy without this: HTTPS to known domains only, never an IP. */
export function isAllowedTarget(hostname: string, port: number): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    port === 443 &&
    host.length <= 253 &&
    /^[a-z0-9.-]+$/.test(host) &&
    ALLOWED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))
  );
}
