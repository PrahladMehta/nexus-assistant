import { describe, expect, it } from 'vitest';
import { REDACTED, redact } from '../../src/core/security/redact.js';
import {
  generateSessionToken,
  hashSessionToken,
  isWellFormedSessionToken,
} from '../../src/core/security/session-token.js';

describe('redact', () => {
  it('redacts sensitive keys at any depth, including arrays', () => {
    const out = redact({
      email: 'a@b.com',
      password: 'p',
      nested: {
        accessToken: 't',
        refresh_token: 'r',
        client_secret: 's',
        apiKey: 'k',
        list: [{ authorization: 'x' }],
      },
    });
    expect(out).toEqual({
      email: 'a@b.com',
      password: REDACTED,
      nested: {
        accessToken: REDACTED,
        refresh_token: REDACTED,
        client_secret: REDACTED,
        apiKey: REDACTED,
        list: [{ authorization: REDACTED }],
      },
    });
  });

  it('keeps usage metrics whose names merely contain "token"', () => {
    expect(redact({ tokenCount: 5, inputTokens: 10 })).toEqual({ tokenCount: 5, inputTokens: 10 });
  });

  it('leaves primitives, dates and buffers intact', () => {
    const d = new Date();
    expect(redact({ when: d, n: 1, s: 'x' })).toEqual({ when: d, n: 1, s: 'x' });
  });
});

describe('session tokens', () => {
  it('generates unique 256-bit base64url tokens', () => {
    const tokens = new Set(Array.from({ length: 100 }, generateSessionToken));
    expect(tokens.size).toBe(100);
    for (const t of tokens) expect(isWellFormedSessionToken(t)).toBe(true);
  });

  it('hashes deterministically to 32 bytes', () => {
    const t = generateSessionToken();
    expect(hashSessionToken(t).equals(hashSessionToken(t))).toBe(true);
    expect(hashSessionToken(t)).toHaveLength(32);
  });

  it('rejects malformed tokens', () => {
    expect(isWellFormedSessionToken('abc')).toBe(false);
    expect(isWellFormedSessionToken(`${generateSessionToken()}!`)).toBe(false);
  });
});
