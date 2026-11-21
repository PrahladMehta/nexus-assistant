import { describe, expect, it } from 'vitest';
import {
  burnPasswordVerification,
  hashPassword,
  passwordProblem,
  verifyPassword,
} from '../../src/modules/auth/password.js';

describe('password policy', () => {
  it.each([
    ['short', /at least 12/],
    ['x'.repeat(129), /at most 128/],
    ['password1234', /too common/],
    ['aaaaaaaaaaaaaa', /repeated/],
  ])('rejects %s', (pw, msg) => {
    expect(passwordProblem(pw)).toMatch(msg);
  });

  it('rejects passwords containing the email local part', () => {
    expect(passwordProblem('my-prahlad-secret-123', 'prahlad@example.com')).toMatch(/email/);
  });

  it('accepts a long passphrase', () => {
    expect(passwordProblem('correct horse battery staple', 'me@example.com')).toBeNull();
  });
});

describe('password hashing', () => {
  it('produces argon2id hashes that verify only the right password', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(hash, 'correct horse battery staple')).toBe(true);
    expect(await verifyPassword(hash, 'wrong horse battery staple')).toBe(false);
  });

  it('salts every hash', async () => {
    const [a, b] = await Promise.all([
      hashPassword('same password here'),
      hashPassword('same password here'),
    ]);
    expect(a).not.toBe(b);
  });

  it('returns false (not throw) for a malformed stored hash', async () => {
    expect(await verifyPassword('not-a-hash', 'whatever')).toBe(false);
  });

  it('burnPasswordVerification completes without throwing', async () => {
    await expect(burnPasswordVerification('anything')).resolves.toBeUndefined();
  });
});
