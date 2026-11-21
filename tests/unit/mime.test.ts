import { describe, expect, it } from 'vitest';
import {
  MimeError,
  buildMime,
  encodeHeaderWord,
  extractText,
} from '../../src/modules/gmail/mime.js';
import { googleProvider } from '../../src/modules/integrations/oauth-providers.js';
import { jarvisMessageId } from '../../src/modules/gmail/gmail.service.js';

const base = {
  to: ['a@example.com'],
  subject: 'Hello',
  body: 'Hi there',
  messageId: 'jarvis-1@jarvis.mail',
};

describe('MIME building', () => {
  it('builds headers and a base64 UTF-8 body', () => {
    const raw = buildMime({ ...base, cc: ['b@example.com'], body: 'Line 1\nनमस्ते' });
    const [head, body] = raw.split('\r\n\r\n');
    expect(head).toContain('To: a@example.com');
    expect(head).toContain('Cc: b@example.com');
    expect(head).toContain('Message-ID: <jarvis-1@jarvis.mail>');
    expect(head).toContain('Content-Type: text/plain; charset=UTF-8');
    expect(Buffer.from(body!.replace(/\r\n/g, ''), 'base64').toString('utf8')).toBe(
      'Line 1\r\nनमस्ते',
    );
  });

  it('encodes non-ASCII subjects as RFC 2047 words', () => {
    expect(encodeHeaderWord('Plain subject')).toBe('Plain subject');
    const encoded = encodeHeaderWord('Réunion — ₹450 bill');
    expect(encoded).toMatch(/^=\?UTF-8\?B\?/);
    const decoded = encoded
      .split('\r\n ')
      .map((w) => Buffer.from(w.replace(/^=\?UTF-8\?B\?|\?=$/g, ''), 'base64').toString('utf8'))
      .join('');
    expect(decoded).toBe('Réunion — ₹450 bill');
  });

  it('blocks header injection and invalid addresses', () => {
    expect(() => buildMime({ ...base, subject: 'Hi\r\nBcc: attacker@evil.example' })).toThrow(
      MimeError,
    );
    expect(() => buildMime({ ...base, to: ['victim@example.com\r\nBcc: x@evil.example'] })).toThrow(
      /not a valid email/,
    );
    expect(() => buildMime({ ...base, to: ['not-an-email'] })).toThrow(MimeError);
    expect(() => buildMime({ ...base, to: [] })).toThrow(/At least one recipient/);
  });

  it('adds reply headers', () => {
    const raw = buildMime({
      ...base,
      inReplyTo: '<orig@mail>',
      references: ['<a@mail>', '<orig@mail>'],
    });
    expect(raw).toContain('In-Reply-To: <orig@mail>');
    expect(raw).toContain('References: <a@mail> <orig@mail>');
  });

  it('extracts plain text, falling back to HTML', () => {
    const b64 = (s: string) => Buffer.from(s).toString('base64url');
    const html = (s: string) => s.replace(/<[^>]+>/g, '');
    expect(
      extractText(
        {
          mimeType: 'multipart/alternative',
          parts: [
            { mimeType: 'text/html', body: { data: b64('<b>x</b>') } },
            { mimeType: 'text/plain', body: { data: b64('plain') } },
          ],
        },
        html,
      ),
    ).toBe('plain');
    expect(
      extractText({ mimeType: 'text/html', body: { data: b64('<p>only html</p>') } }, html),
    ).toBe('only html');
  });

  it('derives distinct, stable Message-IDs from idempotency keys', () => {
    expect(jarvisMessageId('k1')).toBe(jarvisMessageId('k1'));
    expect(jarvisMessageId(`reminder:x:2026-01-01T00:00:00.000Z`)).not.toBe(
      jarvisMessageId(`reminder:x:2026-01-02T00:00:00.000Z`),
    );
  });
});

describe('Google OAuth provider', () => {
  it('requests offline access with PKCE and reads the email from the id_token', () => {
    const p = googleProvider({ clientId: 'id', clientSecret: 'secret' });
    expect(p.usePkce).toBe(true);
    expect(p.extraAuthorizeParams).toMatchObject({ access_type: 'offline', prompt: 'consent' });
    expect(p.scopes).toContain('https://www.googleapis.com/auth/gmail.send');
    const idToken = [
      'h',
      Buffer.from(JSON.stringify({ email: 'me@example.com', sub: '42' })).toString('base64url'),
      's',
    ].join('.');
    expect(
      p.parseTokenResponse({
        access_token: 'a',
        refresh_token: 'r',
        expires_in: 3599,
        scope: 'openid email',
        id_token: idToken,
      }),
    ).toMatchObject({
      accessToken: 'a',
      refreshToken: 'r',
      expiresInSec: 3599,
      scopes: ['openid', 'email'],
      externalAccountLabel: 'me@example.com',
      metadata: { email: 'me@example.com' },
    });
  });
});
