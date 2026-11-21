import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { CryptoError, SecretBox, parseKeyring } from '../../src/core/security/crypto.js';
import {
  SafeFetcher,
  UnsafeUrlError,
  isBlockedAddress,
  type Resolver,
  type Transport,
} from '../../src/core/security/safe-fetch.js';
import {
  blocksToText,
  chunkBlocks,
  markdownToBlocks,
  normalizePageId,
} from '../../src/modules/notion/notion-blocks.js';
import { extractReadable } from '../../src/modules/web/web-reader.js';

const key = () => randomBytes(32).toString('base64');

describe('SecretBox (AES-256-GCM)', () => {
  const box = new SecretBox(parseKeyring(`v1:${key()}`, 'v1'));

  it('round-trips and produces different ciphertexts each time', () => {
    const a = box.encrypt('token-123', 'u1:notion:access');
    const b = box.encrypt('token-123', 'u1:notion:access');
    expect(a.data.equals(b.data)).toBe(false);
    expect(a.data.toString('utf8')).not.toContain('token-123');
    expect(box.decrypt(a.data, a.keyVersion, 'u1:notion:access')).toBe('token-123');
  });

  it('rejects tampering and ciphertexts moved to another owner', () => {
    const a = box.encrypt('token-123', 'u1:notion:access');
    expect(() => box.decrypt(a.data, 'v1', 'u2:notion:access')).toThrow(CryptoError);
    const tampered = Buffer.from(a.data);
    tampered[tampered.length - 1]! ^= 1;
    expect(() => box.decrypt(tampered, 'v1', 'u1:notion:access')).toThrow(CryptoError);
  });

  it('supports key rotation: old versions decrypt, new data uses the current key', () => {
    const k1 = key();
    const old = new SecretBox(parseKeyring(`v1:${k1}`, 'v1')).encrypt('secret', 'aad');
    const rotated = new SecretBox(parseKeyring(`v1:${k1},v2:${key()}`, 'v2'));
    expect(rotated.decrypt(old.data, 'v1', 'aad')).toBe('secret');
    expect(rotated.needsRotation('v1')).toBe(true);
    expect(rotated.encrypt('x', 'aad').keyVersion).toBe('v2');
  });

  it('validates the keyring', () => {
    expect(() => parseKeyring('v1:short', 'v1')).toThrow(/32 bytes/);
    expect(() => parseKeyring(`v1:${key()}`, 'v2')).toThrow(/not in ENCRYPTION_KEYS/);
    expect(() => parseKeyring(`v1:${key()},v1:${key()}`, 'v1')).toThrow(/Duplicate/);
  });
});

describe('SSRF protection', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.5.4',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
  ])('blocks %s', (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each(['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111'])('allows public %s', (ip) =>
    expect(isBlockedAddress(ip)).toBe(false),
  );

  const html = (body: string) => ({
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: (async function* () {
      yield Buffer.from(body);
    })(),
  });

  function fetcher(
    dns: Record<string, string[]>,
    routes: Record<string, () => ReturnType<Transport>>,
    opts = {},
  ) {
    const seen: { url: string; ip: string }[] = [];
    const resolver: Resolver = async (host) =>
      (dns[host] ?? []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    const transport: Transport = async ({ url, address }) => {
      seen.push({ url: url.toString(), ip: address.address });
      const route = routes[url.toString()];
      if (!route) throw new Error(`no route ${url}`);
      return route();
    };
    return { f: new SafeFetcher(resolver, transport, opts), seen };
  }

  it('fetches public pages and pins the connection to the validated IP', async () => {
    const { f, seen } = fetcher(
      { 'news.example': ['93.184.216.34'] },
      { 'https://news.example/a': async () => html('<p>hi</p>') },
    );
    const res = await f.get('https://news.example/a');
    expect(res).toMatchObject({ status: 200, contentType: 'text/html', body: '<p>hi</p>' });
    expect(seen).toEqual([{ url: 'https://news.example/a', ip: '93.184.216.34' }]);
  });

  it('refuses hosts where ANY resolved address is private (DNS rebinding)', async () => {
    const { f, seen } = fetcher({ 'rebind.example': ['93.184.216.34', '127.0.0.1'] }, {});
    await expect(f.get('https://rebind.example/')).rejects.toMatchObject({
      code: 'BLOCKED_ADDRESS',
    });
    expect(seen).toEqual([]);
  });

  it('re-validates every redirect hop and limits the count', async () => {
    const redirect = (to: string) => async () => ({
      status: 302,
      headers: { location: to },
      body: (async function* () {})(),
    });
    const { f } = fetcher(
      { 'a.example': ['93.184.216.34'], 'internal.example': ['10.0.0.5'] },
      { 'https://a.example/': redirect('http://internal.example/admin') },
    );
    await expect(f.get('https://a.example/')).rejects.toMatchObject({ code: 'BLOCKED_ADDRESS' });

    const loop = fetcher(
      { 'a.example': ['93.184.216.34'] },
      { 'https://a.example/': redirect('https://a.example/') },
    );
    await expect(loop.f.get('https://a.example/')).rejects.toMatchObject({
      code: 'TOO_MANY_REDIRECTS',
    });

    const metadata = fetcher(
      { 'a.example': ['93.184.216.34'] },
      { 'https://a.example/': redirect('http://169.254.169.254/latest') },
    );
    await expect(metadata.f.get('https://a.example/')).rejects.toMatchObject({
      code: 'BLOCKED_ADDRESS',
    });
  });

  it('rejects bad schemes, ports, credentials and local names', async () => {
    const { f } = fetcher({}, {});
    for (const url of [
      'file:///etc/passwd',
      'ftp://x.example/',
      'http://x.example:8080/',
      'http://user:pw@x.example/',
      'not a url',
    ]) {
      await expect(f.get(url)).rejects.toMatchObject({ code: 'INVALID_URL' });
    }
    for (const url of [
      'http://localhost/',
      'http://printer.local/',
      'http://db.internal/',
      'http://[::1]/',
    ]) {
      await expect(f.get(url)).rejects.toMatchObject({ code: 'BLOCKED_ADDRESS' });
    }
  });

  it('enforces size and content-type limits', async () => {
    const { f } = fetcher(
      { 'a.example': ['93.184.216.34'] },
      {
        'https://a.example/big': async () => html('x'.repeat(2_000)),
        'https://a.example/pdf': async () => ({
          status: 200,
          headers: { 'content-type': 'application/pdf' },
          body: (async function* () {})(),
        }),
        'https://a.example/404': async () => ({
          status: 404,
          headers: {},
          body: (async function* () {})(),
        }),
      },
      { maxBytes: 1_000 },
    );
    await expect(f.get('https://a.example/big')).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(f.get('https://a.example/pdf')).rejects.toMatchObject({
      code: 'UNSUPPORTED_CONTENT',
    });
    await expect(f.get('https://a.example/404')).rejects.toMatchObject({
      code: 'HTTP_ERROR',
      status: 404,
    });
  });

  it('times out slow servers', async () => {
    const { f } = fetcher(
      { 'slow.example': ['93.184.216.34'] },
      {
        'https://slow.example/': () =>
          new Promise((_, reject) => setTimeout(() => reject(new Error('socket hang up')), 200)),
      },
      { timeoutMs: 50 },
    );
    await expect(f.get('https://slow.example/')).rejects.toBeInstanceOf(UnsafeUrlError);
  });
});

describe('readable extraction', () => {
  it('pulls the article text and title out of page chrome', () => {
    const page = extractReadable(
      'https://news.example/a',
      `<html><head><title>Big News | Site</title></head><body>
        <nav>Home | About | Login</nav>
        <article><h1>Big News</h1><p>${'The council approved the new park budget after a long debate. '.repeat(10)}</p>
        <p>Residents will see construction start in spring.</p></article>
        <footer>© Site</footer></body></html>`,
      'text/html',
    );
    expect(page.title).toMatch(/Big News/);
    expect(page.text).toContain('Residents will see construction start in spring.');
    expect(page.text).not.toContain('Login');
  });
});

describe('notion blocks', () => {
  it('converts markdown to Notion blocks and back', () => {
    const md = [
      '# Title',
      'Intro line one',
      'line two',
      '',
      '- a',
      '* b',
      '1. first',
      '- [ ] todo',
      '- [x] done',
      '> quote',
      '---',
      '```',
      'code',
      '```',
    ].join('\n');
    const blocks = markdownToBlocks(md);
    expect(blocks.map((b) => b.type)).toEqual([
      'heading_1',
      'paragraph',
      'bulleted_list_item',
      'bulleted_list_item',
      'numbered_list_item',
      'to_do',
      'to_do',
      'quote',
      'divider',
      'code',
    ]);
    expect((blocks[5] as unknown as { to_do: { checked: boolean } }).to_do.checked).toBe(false);
    const roundTrip = blocksToText(
      blocks.map((b) => {
        const inner = b[b.type] as { rich_text?: { text: { content: string } }[] };
        return {
          ...b,
          [b.type]: {
            ...inner,
            rich_text: inner.rich_text?.map((t) => ({ plain_text: t.text.content })),
          },
        };
      }),
    );
    expect(roundTrip).toContain('# Title');
    expect(roundTrip).toContain('Intro line one\nline two');
    expect(roundTrip).toContain('- [x] done');
  });

  it('splits long text at 2000 chars and batches 100 blocks per request', () => {
    const [para] = markdownToBlocks('x'.repeat(4500));
    expect(
      (para as unknown as { paragraph: { rich_text: unknown[] } }).paragraph.rich_text,
    ).toHaveLength(3);
    const many = markdownToBlocks(Array.from({ length: 250 }, (_, i) => `- item ${i}`).join('\n'));
    expect(chunkBlocks(many).map((c) => c.length)).toEqual([100, 100, 50]);
  });

  it('normalises page ids and URLs', () => {
    const id = '1a2b3c4d5e6f47089a0b1c2d3e4f5061';
    expect(normalizePageId(id)).toBe('1a2b3c4d-5e6f-4708-9a0b-1c2d3e4f5061');
    expect(normalizePageId(`https://www.notion.so/My-Page-${id}?pvs=4`)).toBe(
      '1a2b3c4d-5e6f-4708-9a0b-1c2d3e4f5061',
    );
    expect(normalizePageId('nope')).toBeNull();
  });
});
