import { createHash, randomBytes } from 'node:crypto';

/** 32 random bytes, base64url — sent to the client exactly once. */
export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Only this hash is stored, so a DB leak does not leak usable sessions. */
export function hashSessionToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function isWellFormedSessionToken(token: string): boolean {
  return TOKEN_SHAPE.test(token);
}
