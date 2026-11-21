import type { PublicUser } from '../users/users.types.js';

export interface AuthContext {
  userId: string;
  sessionId: string;
  /** How the token arrived; CSRF origin checks only matter for cookies. */
  via: 'cookie' | 'bearer';
}

export interface IssuedSession {
  /** Raw token — returned to the client once, never stored. */
  token: string;
  sessionId: string;
  expiresAt: Date;
}

export interface AuthResult {
  user: PublicUser;
  session: IssuedSession;
}
