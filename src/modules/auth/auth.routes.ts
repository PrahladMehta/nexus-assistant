import { Router, type RequestHandler } from 'express';
import type { Config } from '../../config/env.js';
import { parseBody } from '../../core/http/validate.js';
import { sendCreated, sendNoContent, sendOk } from '../../core/http/response.js';
import { requestContext } from '../../core/http/request-context.js';
import type { UsersService } from '../users/users.service.js';
import type { AuthService } from './auth.service.js';
import type { AuthResult } from './auth.types.js';
import { ChangePasswordBody, LoginBody, RegisterBody } from './auth.validation.js';
import { authOf, clearSessionCookie, setSessionCookie } from './auth.middleware.js';

interface AuthRouteDeps {
  auth: AuthService;
  users: UsersService;
  config: Config['auth'];
  requireAuth: RequestHandler;
  apiRateLimit: RequestHandler;
  loginRateLimits: RequestHandler[];
  registerRateLimit: RequestHandler;
}

function present(result: AuthResult, client: 'web' | 'native') {
  return {
    user: result.user,
    session: {
      expiresAt: result.session.expiresAt.toISOString(),
      // Only native clients get the token in the body; browsers rely on the HttpOnly cookie.
      ...(client === 'native' ? { token: result.session.token } : {}),
    },
  };
}

export function authRoutes(deps: AuthRouteDeps): Router {
  const router = Router();

  router.post('/register', deps.registerRateLimit, async (req, res) => {
    const body = parseBody(RegisterBody, req);
    const result = await deps.auth.register(body, requestContext(req));
    setSessionCookie(res, deps.config, result.session);
    sendCreated(req, res, present(result, body.client));
  });

  router.post('/login', ...deps.loginRateLimits, async (req, res) => {
    const body = parseBody(LoginBody, req);
    const result = await deps.auth.login(body, requestContext(req));
    setSessionCookie(res, deps.config, result.session);
    sendOk(req, res, present(result, body.client));
  });

  router.post('/logout', deps.requireAuth, async (req, res) => {
    await deps.auth.logout(authOf(req), requestContext(req));
    clearSessionCookie(res, deps.config);
    sendNoContent(res);
  });

  router.get('/me', deps.requireAuth, deps.apiRateLimit, async (req, res) => {
    sendOk(req, res, { user: await deps.users.getProfile(authOf(req).userId) });
  });

  router.post('/change-password', deps.requireAuth, deps.apiRateLimit, async (req, res) => {
    const body = parseBody(ChangePasswordBody, req);
    sendOk(req, res, await deps.auth.changePassword(authOf(req), body, requestContext(req)));
  });

  return router;
}
