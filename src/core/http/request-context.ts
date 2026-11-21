import type { Request } from 'express';
import { clientIp } from '../security/rate-limiter.js';

/** Who/where a request came from — passed to services for audit logging. */
export interface RequestContext {
  requestId: string;
  ip: string | null;
  userAgent: string | null;
}

export function requestContext(req: Request): RequestContext {
  const ip = clientIp(req);
  return {
    requestId: String(req.id ?? ''),
    ip: ip === 'unknown' ? null : ip,
    userAgent: req.get('user-agent')?.slice(0, 512) ?? null,
  };
}

export const SYSTEM_CONTEXT: RequestContext = { requestId: 'system', ip: null, userAgent: null };
