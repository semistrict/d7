export const DOCKYARD_PERMISSIONS = [
  "org:manage",
  "org:members:manage",
  "projects:manage",
  "threads:read",
  "threads:share",
  "threads:write",
] as const;

export type DockyardPermission = (typeof DOCKYARD_PERMISSIONS)[number] | (string & {});

export const DOCKYARD_ROLE_PERMISSIONS: Readonly<
  Record<string, ReadonlyArray<DockyardPermission>>
> = {
  admin: [
    "org:manage",
    "org:members:manage",
    "projects:manage",
    "threads:read",
    "threads:share",
    "threads:write",
  ],
  member: ["projects:manage", "threads:read", "threads:share", "threads:write"],
  viewer: ["threads:read"],
};

export interface DockyardOrgRoles {
  readonly role: string;
  readonly roles?: ReadonlyArray<string>;
  readonly permissions?: ReadonlyArray<string>;
}

export function permissionsForRole(role: string): ReadonlyArray<DockyardPermission> {
  const normalized = role.trim().toLowerCase();
  if (normalized === "admin" || normalized === "owner") {
    return DOCKYARD_ROLE_PERMISSIONS.admin!;
  }
  if (normalized === "viewer") {
    return DOCKYARD_ROLE_PERMISSIONS.viewer!;
  }
  return DOCKYARD_ROLE_PERMISSIONS.member!;
}

export function isDockyardOrgAdmin(member: DockyardOrgRoles): boolean {
  return (
    member.role === "admin" ||
    Boolean(member.roles?.includes("admin")) ||
    Boolean(member.permissions?.includes("org:manage"))
  );
}

export function hasDockyardPermission(
  member: DockyardOrgRoles,
  permission: DockyardPermission,
): boolean {
  return isDockyardOrgAdmin(member) || Boolean(member.permissions?.includes(permission));
}
