function shortStableHash(input: string): string {
  // Deterministic 64-bit FNV-1a (two 32-bit halves) for collision-resistant DO names.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function vmIdForThread(orgId: string, threadId: string): string {
  const cleanOrg = orgId.replace(/[^a-zA-Z0-9-]/g, "").slice(-10);
  const scopeHash = shortStableHash(`${orgId}:${threadId}`);
  const cleanThread = threadId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16);
  return `dy7-t-${cleanOrg}-${scopeHash}-${cleanThread}`.toLowerCase();
}

export function vmIdForDurablePiThread(orgId: string, threadId: string): string {
  const cleanOrg = orgId.replace(/[^a-zA-Z0-9-]/g, "").slice(-10);
  const scopeHash = shortStableHash(`${orgId}:${threadId}`);
  const cleanThread = threadId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16);
  return `dy7-pi-${cleanOrg}-${scopeHash}-${cleanThread}`.toLowerCase();
}

export function isDurablePiSandboxId(sandboxId: string | null | undefined): boolean {
  return typeof sandboxId === "string" && sandboxId.startsWith("dy7-pi-");
}

export function vmIdForRepoBase(orgId: string, projectId: string): string {
  const cleanOrg = orgId.replace(/[^a-zA-Z0-9-]/g, "").slice(-12);
  const cleanProj = projectId.replace(/[^a-zA-Z0-9-]/g, "").slice(-24);
  return `dy7-base-${cleanOrg}-${cleanProj}`.toLowerCase();
}

export function vmIdForProviderProbe(orgId: string, userId: string): string {
  const cleanOrg = orgId.replace(/[^a-zA-Z0-9-]/g, "").slice(-12);
  const cleanUser = userId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16);
  return `dy7-probe-${cleanOrg}-${cleanUser}`.toLowerCase();
}

export function hubIdForOrg(orgId: string): string {
  const cleanOrg = orgId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16);
  const orgHash = shortStableHash(orgId);
  return `dy7-hub-org-${cleanOrg}-${orgHash}`.toLowerCase();
}

/** @deprecated Legacy per-user hub id retained only for one-time lazy legacy hub import. */
export function hubIdForUserOrg(orgId: string, userId: string): string {
  const cleanOrg = orgId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16);
  const cleanUser = userId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16);
  return `dy7-hub-${cleanOrg}-${cleanUser}`.toLowerCase();
}

/** @deprecated Legacy per-user VM id retained only for migrating/reading old diagnostics if needed. */
export function vmIdForUserOrg(orgId: string, userId: string): string {
  const cleanOrg = orgId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16);
  const cleanUser = userId.replace(/[^a-zA-Z0-9-]/g, "").slice(-16);
  return `dy7-u-${cleanOrg}-${cleanUser}`.toLowerCase();
}
