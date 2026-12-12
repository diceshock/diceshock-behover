/**
 * Single source of truth for account role precedence. Used when merging two
 * identities (the strongest role survives) and when picking the surviving
 * account for a verified phone number.
 */
export const ROLE_PRIORITY: Record<string, number> = {
  customer: 0,
  member: 1,
  host: 2,
  staff: 3,
  admin: 4,
};

export function rolePriority(role: string | null | undefined): number {
  return role ? (ROLE_PRIORITY[role] ?? 0) : 0;
}
