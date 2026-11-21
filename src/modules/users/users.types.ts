import type { UserRow } from './users.schema.js';

/** The user shape returned by the API — never includes the password hash. */
export interface PublicUser {
  id: string;
  email: string;
  displayName: string | null;
  status: 'active' | 'disabled';
  createdAt: string;
}

export function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}
