import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { Agent, request } from 'undici';

/**
 * SSRF-safe HTTP GET for user/LLM-supplied URLs.
 * - http/https only, default ports only, no credentials in the URL
 * - every resolved address must be public (private, loopback, link-local, CGNAT,
 *   multicast, reserved, IPv4-mapped IPv6 … are refused)
 * - the TCP connection is pinned to the validated IP (no DNS-rebinding window)
 * - redirects are followed manually (max 3) and each hop is re-validated
 * - time, size and content-type limits
 */

export class UnsafeUrlError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'INVALID_URL'
      | 'BLOCKED_ADDRESS'
      | 'TOO_MANY_REDIRECTS'
      | 'TOO_LARGE'
      | 'UNSUPPORTED_CONTENT'
      | 'HTTP_ERROR'
      | 'TIMEOUT'
      | 'NETWORK',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** True if the address must never be contacted. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    const lower = address.toLowerCase();
    // IPv4-mapped / -compatible forms: check the embedded IPv4 address.
    const mapped = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return blocked.check(mapped[1]!, 'ipv4');
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
    if (hexMapped) {
      const n = (parseInt(hexMapped[1]!, 16) << 16) | parseInt(hexMapped[2]!, 16);
      return blocked.check(
        [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'),
        'ipv4',
      );
    }
    return blocked.check(address, 'ipv6');
  }
  return true; // not an IP at all
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  contentType: string;
  body: string;
}

export interface SafeFetchOptions {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects: number;
  allowedContentTypes: string[];
}

export const DEFAULT_SAFE_FETCH_OPTIONS: SafeFetchOptions = {
  maxBytes: 2 * 1024 * 1024,
  timeoutMs: 10_000,
  maxRedirects: 3,
  allowedContentTypes: ['text/html', 'text/plain', 'application/xhtml+xml'],
};

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

/** Performs one request to `url` connected to the pinned `address` (no redirects followed). */
export type Transport = (input: {
  url: URL;
  address: ResolvedAddress;
  signal: AbortSignal;
  headers: Record<string, string>;
}) => Promise<{
  status: number;
  headers: Record<string, string | undefined>;
  body: AsyncIterable<Uint8Array>;
}>;

export const systemResolver: Resolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((a) => ({
    address: a.address,
    family: a.family as 4 | 6,
  }));

/** undici request with the connection pinned to the already-validated IP (redirects not followed). */
export const pinnedTransport: Transport = async ({ url, address, signal, headers }) => {
  const agent = new Agent({
    connect: {
      // Node may ask for one address or (with autoSelectFamily) for all of them.
      lookup: ((_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
        if (opts?.all) cb(null, [{ address: address.address, family: address.family }]);
        else cb(null, address.address, address.family);
      }) as never,
    },
    headersTimeout: 10_000,
    bodyTimeout: 10_000,
  });
  try {
    const res = await request(url, { method: 'GET', headers, signal, dispatcher: agent });
    const flat: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      flat[k.toLowerCase()] = Array.isArray(v) ? v[0] : (v ?? undefined);
    }
    async function* body() {
      try {
        for await (const chunk of res.body) yield chunk as Uint8Array;
      } finally {
        await agent.close().catch(() => undefined);
      }
    }
    return { status: res.statusCode, headers: flat, body: body() };
  } catch (err) {
    await agent.close().catch(() => undefined);
    throw err;
  }
};

export class SafeFetcher {
  private readonly opts: SafeFetchOptions;

  constructor(
    private readonly resolver: Resolver = systemResolver,
    private readonly transport: Transport = pinnedTransport,
    opts: Partial<SafeFetchOptions> = {},
  ) {
    this.opts = { ...DEFAULT_SAFE_FETCH_OPTIONS, ...opts };
  }

  /** Validates scheme/port/credentials and resolves to a single safe address. */
  async check(raw: string): Promise<{ url: URL; address: ResolvedAddress }> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new UnsafeUrlError('Not a valid URL', 'INVALID_URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      throw new UnsafeUrlError('Only http and https URLs can be read', 'INVALID_URL');
    if (url.username || url.password)
      throw new UnsafeUrlError('URLs with credentials are not allowed', 'INVALID_URL');
    if (url.port && !['80', '443'].includes(url.port))
      throw new UnsafeUrlError('Only standard web ports are allowed', 'INVALID_URL');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!host || /(^|\.)localhost$/i.test(host) || /\.(internal|local|localdomain)$/i.test(host)) {
      throw new UnsafeUrlError('That host is not allowed', 'BLOCKED_ADDRESS');
    }

    let addresses: ResolvedAddress[];
    if (isIP(host)) addresses = [{ address: host, family: isIP(host) as 4 | 6 }];
    else {
      try {
        addresses = await this.resolver(host);
      } catch {
        throw new UnsafeUrlError(`Could not resolve ${host}`, 'NETWORK');
      }
    }
    if (!addresses.length) throw new UnsafeUrlError(`Could not resolve ${host}`, 'NETWORK');
    // If ANY address is internal, refuse: an attacker controls which one gets used.
    if (addresses.some((a) => isBlockedAddress(a.address))) {
      throw new UnsafeUrlError(
        'That address points to a private or reserved network',
        'BLOCKED_ADDRESS',
      );
    }
    return { url, address: addresses[0]! };
  }

  async get(raw: string, signal?: AbortSignal): Promise<SafeFetchResult> {
    const timeout = AbortSignal.timeout(this.opts.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let current = raw;
    try {
      for (let hop = 0; hop <= this.opts.maxRedirects; hop += 1) {
        const { url, address } = await this.check(current);
        const res = await this.transport({
          url,
          address,
          signal: combined,
          headers: {
            'user-agent': 'Mozilla/5.0 (compatible; JarvisReader/1.0)',
            accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
          },
        });
        if (res.status >= 300 && res.status < 400 && res.headers.location) {
          await drain(res.body);
          current = new URL(res.headers.location, url).toString();
          continue;
        }
        if (res.status < 200 || res.status >= 300) {
          await drain(res.body);
          throw new UnsafeUrlError(
            `The page returned HTTP ${res.status}`,
            'HTTP_ERROR',
            res.status,
          );
        }
        const contentType = (res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
        if (!this.opts.allowedContentTypes.includes(contentType)) {
          await drain(res.body);
          throw new UnsafeUrlError(
            `Unsupported content type "${contentType || 'unknown'}"`,
            'UNSUPPORTED_CONTENT',
          );
        }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > this.opts.maxBytes) {
          await drain(res.body);
          throw new UnsafeUrlError('The page is too large', 'TOO_LARGE');
        }
        const body = await readLimited(
          res.body,
          this.opts.maxBytes,
          charsetOf(res.headers['content-type']),
        );
        return { url: url.toString(), status: res.status, contentType, body };
      }
      throw new UnsafeUrlError('Too many redirects', 'TOO_MANY_REDIRECTS');
    } catch (err) {
      if (err instanceof UnsafeUrlError) throw err;
      if (timeout.aborted) throw new UnsafeUrlError('The page took too long to respond', 'TIMEOUT');
      if (signal?.aborted) throw err;
      throw new UnsafeUrlError(`Could not fetch the page: ${(err as Error).message}`, 'NETWORK');
    }
  }
}

function charsetOf(contentType: string | undefined): string {
  const match = /charset=([^;]+)/i.exec(contentType ?? '');
  const charset = match?.[1]?.trim().toLowerCase().replace(/"/g, '');
  return charset &&
    ['utf-8', 'utf8', 'iso-8859-1', 'latin1', 'windows-1252', 'us-ascii'].includes(charset)
    ? charset
    : 'utf-8';
}

async function readLimited(
  body: AsyncIterable<Uint8Array>,
  maxBytes: number,
  charset: string,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new UnsafeUrlError('The page is too large', 'TOO_LARGE');
    chunks.push(chunk);
  }
  return new TextDecoder(charset).decode(Buffer.concat(chunks));
}

async function drain(body: AsyncIterable<Uint8Array>): Promise<void> {
  try {
    for await (const _ of body) {
      // discard
    }
  } catch {
    // ignore
  }
}
