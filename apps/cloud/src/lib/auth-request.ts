/** A path on `origin` to land on after sign-in, or `/` for anything that could leave it. */
export function sanitizeReturnTo(raw: string | null | undefined, origin: string): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "/";
  try {
    const parsed = new URL(raw, origin);
    // Dot segments can normalize to `//host/...`, which a browser follows to another host.
    if (parsed.origin !== origin || parsed.pathname.startsWith("//")) return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

/**
 * Whether a state-changing request comes from this origin's own pages (the SDK's rule). Org
 * subdomains are same-site siblings, so `SameSite=Lax` alone does not keep them out.
 */
export function fromOwnPage(request: Request, allowNavigation: boolean): boolean {
  const origin = request.headers.get("Origin");
  if (origin !== null) return origin === new URL(request.url).origin;
  const site = request.headers.get("Sec-Fetch-Site");
  if (site === null) return true;
  return site === "same-origin" || (allowNavigation && site === "none");
}
