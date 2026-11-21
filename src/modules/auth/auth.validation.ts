import { z } from 'zod';
import { PASSWORD_MAX_LENGTH } from './password.js';
import { DisplayName } from '../users/users.validation.js';
import { TimeZone } from '../settings/settings.validation.js';

export const Email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email('Must be a valid email address'));

/**
 * `client: "native"` returns the session token in the body (for Bearer auth).
 * Browsers use the default ("web"): HttpOnly cookie only, token never exposed to JS.
 */
const ClientType = z.enum(['web', 'native']).default('web');

export const RegisterBody = z.strictObject({
  email: Email,
  // Strength rules are checked in the service so the message can consider the email.
  password: z.string().max(PASSWORD_MAX_LENGTH),
  displayName: DisplayName.optional(),
  timezone: TimeZone.optional(),
  client: ClientType,
});
export type RegisterBody = z.infer<typeof RegisterBody>;

export const LoginBody = z.strictObject({
  email: Email,
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  client: ClientType,
});
export type LoginBody = z.infer<typeof LoginBody>;

export const ChangePasswordBody = z.strictObject({
  currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  newPassword: z.string().max(PASSWORD_MAX_LENGTH),
});
export type ChangePasswordBody = z.infer<typeof ChangePasswordBody>;
