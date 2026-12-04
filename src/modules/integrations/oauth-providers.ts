import type { Config } from '../../config/env.js';
import { normalizePageId } from '../notion/notion-blocks.js';
import type { IntegrationMetadata } from './integrations.schema.js';

export type ProviderId = 'notion' | 'google';

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresInSec?: number;
  scopes?: string[];
  externalAccountId?: string;
  externalAccountLabel?: string;
  metadata?: IntegrationMetadata;
}

/** Everything provider-specific about an OAuth 2.0 authorization-code flow. */
export interface OAuthProvider {
  id: ProviderId;
  label: string;
  authorizeUrl: string;
  tokenUrl: string;
  /** Best-effort token revocation at the provider. */
  revoke?(token: string, fetchFn: typeof fetch, signal: AbortSignal): Promise<void>;
  clientId: string;
  clientSecret: string;
  scopes: string[];
  usePkce: boolean;
  /** How the client authenticates at the token endpoint. */
  tokenAuth: 'basic' | 'body';
  tokenBodyFormat: 'json' | 'form';
  extraAuthorizeParams: Record<string, string>;
  parseTokenResponse(json: Record<string, unknown>): TokenSet;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** Notion public integration (per-user OAuth). No PKCE support on Notion's side. */
export function notionProvider(cfg: NonNullable<Config['integrations']['notion']>): OAuthProvider {
  const base = cfg.apiBaseUrl.replace(/\/$/, '');
  return {
    id: 'notion',
    label: 'Notion',
    authorizeUrl: `${base}/oauth/authorize`,
    tokenUrl: `${base}/oauth/token`,
    revoke: async (token, fetchFn, signal) => {
      await fetchFn(`${base}/oauth/revoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`,
        },
        body: JSON.stringify({ token }),
        signal,
      });
    },
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    scopes: [],
    usePkce: false,
    tokenAuth: 'basic',
    tokenBodyFormat: 'json',
    extraAuthorizeParams: { owner: 'user' },
    parseTokenResponse: (json) => {
      const accessToken = str(json.access_token);
      if (!accessToken) throw new Error('Notion token response has no access_token');
      const owner = (json.owner ?? {}) as { user?: { name?: string; person?: { email?: string } } };
      const template = str(json.duplicated_template_id);
      const templatePage = template ? normalizePageId(template) : null;
      return {
        accessToken,
        refreshToken: str(json.refresh_token),
        expiresInSec: num(json.expires_in),
        externalAccountId: str(json.workspace_id) ?? str(json.bot_id),
        externalAccountLabel: str(json.workspace_name) ?? owner.user?.person?.email,
        metadata: {
          workspaceId: str(json.workspace_id),
          workspaceName: str(json.workspace_name),
          botId: str(json.bot_id),
          // With a template configured on the integration, Notion copies it into the
          // user's workspace while connecting; that copy becomes their Jarvis folder.
          ...(templatePage ? { rootPageId: templatePage, rootPageTitle: null } : {}),
        },
      };
    },
  };
}

export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.send',
  // Requested up front so Calendar (next phase) does not need a second consent.
  'https://www.googleapis.com/auth/calendar.events',
];

/** Email from the id_token returned directly by Google's token endpoint over TLS. */
function emailFromIdToken(idToken: string | undefined): { email?: string; sub?: string } {
  if (!idToken) return {};
  try {
    const payload = JSON.parse(
      Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as {
      email?: string;
      sub?: string;
    };
    return { email: payload.email, sub: payload.sub };
  } catch {
    return {};
  }
}

/** Google (Gmail + Calendar), Authorization Code + PKCE with offline access. */
export function googleProvider(cfg: { clientId: string; clientSecret: string }): OAuthProvider {
  return {
    id: 'google',
    label: 'Google',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    scopes: GOOGLE_SCOPES,
    usePkce: true,
    tokenAuth: 'body',
    tokenBodyFormat: 'form',
    extraAuthorizeParams: {
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
    },
    revoke: async (token, fetchFn, signal) => {
      await fetchFn('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
        signal,
      });
    },
    parseTokenResponse: (json) => {
      const accessToken = str(json.access_token);
      if (!accessToken) throw new Error('Google token response has no access_token');
      const id = emailFromIdToken(str(json.id_token));
      return {
        accessToken,
        refreshToken: str(json.refresh_token),
        expiresInSec: num(json.expires_in),
        scopes: str(json.scope)?.split(' ').filter(Boolean),
        externalAccountId: id.sub,
        externalAccountLabel: id.email,
        metadata: id.email ? { email: id.email } : {},
      };
    },
  };
}
