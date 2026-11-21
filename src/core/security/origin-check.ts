import type { RequestHandler } from 'express';
import { ForbiddenError } from '../errors/app-error.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function originOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return 'invalid';
  }
}

/**
 * CSRF defence in depth (on top of SameSite=Lax cookies): a state-changing request that
 * carries a browser Origin/Referer must come from an allowed origin. Requests with neither
 * header (server-to-server, native apps, QStash) are not browser-initiated and pass.
 */
export function originCheck(allowedOrigins: string[]): RequestHandler {
  const allowed = new Set(
    allowedOrigins.map((o) => originOf(o)).filter((o): o is string => !!o && o !== 'invalid'),
  );
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const origin = originOf(req.get('origin')) ?? originOf(req.get('referer'));
    if (origin === null || allowed.has(origin)) return next();
    throw new ForbiddenError('Cross-origin request blocked');
  };
}
