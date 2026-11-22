import type { Request, RequestHandler, Response } from 'express';
import type { Config } from '../../config/env.js';
import { UnauthenticatedError } from '../../core/errors/app-error.js';
import type { AuthService } from './auth.service.js';
import { annotateObs } from '../../core/observability/context.js';
import type { IssuedSession } from './auth.types.js';

export function extractToken(
  req: Request,
  cookieName: string,
): { token: string; via: 'cookie' | 'bearer' } | null {
  const header = req.get('authorization');
  if (header) {
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match?.[1]) throw new UnauthenticatedError('Malformed Authorization header');
    return { token: match[1], via: 'bearer' };
  }
  const cookie = (req.cookies as Record<string, string> | undefined)?.[cookieName];
  return cookie ? { token: cookie, via: 'cookie' } : null;
}

/** Resolves the session; the user id always comes from here, never from the request body. */
export function requireAuth(auth: AuthService, config: Config['auth']): RequestHandler {
  return async (req, _res, next) => {
    const found = extractToken(req, config.cookieName);
    if (!found) throw new UnauthenticatedError();
    const ctx = await auth.authenticate(found.token, found.via);
    req.auth = { userId: ctx.userId, sessionId: ctx.sessionId, via: ctx.via };
    annotateObs({ userId: ctx.userId });
    next();
  };
}

export function setSessionCookie(
  res: Response,
  config: Config['auth'],
  session: IssuedSession,
): void {
  res.cookie(config.cookieName, session.token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'lax',
    path: '/',
    expires: session.expiresAt,
  });
}

export function clearSessionCookie(res: Response, config: Config['auth']): void {
  res.clearCookie(config.cookieName, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'lax',
    path: '/',
  });
}

/** Narrowing helper for route handlers mounted behind requireAuth. */
export function authOf(req: Request) {
  if (!req.auth) throw new UnauthenticatedError();
  return req.auth;
}
