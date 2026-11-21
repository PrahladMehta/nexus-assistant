import { createHash } from 'node:crypto';
import type { RequestHandler, Request } from 'express';
import { sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import type { Clock } from '../time/clock.js';
import { RateLimitedError } from '../errors/app-error.js';
import { rateLimits } from './rate-limit.schema.js';

export interface RateLimitRule {
  limit: number;
  windowSec: number;
}

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  remaining: number;
  resetAt: Date;
}

/** Fixed-window counter stored in Postgres — one atomic upsert per check. */
export class RateLimiter {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async consume(key: string, rule: RateLimitRule): Promise<RateLimitResult> {
    const windowMs = rule.windowSec * 1000;
    const nowMs = this.clock.now().getTime();
    const windowStart = new Date(Math.floor(nowMs / windowMs) * windowMs);

    const [row] = await this.db
      .insert(rateLimits)
      .values({ key, windowStart, count: 1 })
      .onConflictDoUpdate({
        target: [rateLimits.key, rateLimits.windowStart],
        set: { count: sql`${rateLimits.count} + 1` },
      })
      .returning({ count: rateLimits.count });

    const count = row?.count ?? 1;
    return {
      allowed: count <= rule.limit,
      count,
      remaining: Math.max(0, rule.limit - count),
      resetAt: new Date(windowStart.getTime() + windowMs),
    };
  }
}

/** Hashes identifiers (e.g. emails) so the rate_limits table holds no PII. */
export function hashKeyPart(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 22);
}

export function clientIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

export function rateLimitMiddleware(
  limiter: RateLimiter,
  name: string,
  rule: RateLimitRule,
  keyOf: (req: Request) => string | null,
  clock: Clock,
): RequestHandler {
  return async (req, res, next) => {
    const keyPart = keyOf(req);
    if (keyPart === null) return next();
    const result = await limiter.consume(`${name}:${keyPart}`, rule);
    const resetSec = Math.max(
      0,
      Math.ceil((result.resetAt.getTime() - clock.now().getTime()) / 1000),
    );
    res.setHeader('RateLimit-Limit', String(rule.limit));
    res.setHeader('RateLimit-Remaining', String(result.remaining));
    res.setHeader('RateLimit-Reset', String(resetSec));
    if (!result.allowed) throw new RateLimitedError(resetSec);
    next();
  };
}
