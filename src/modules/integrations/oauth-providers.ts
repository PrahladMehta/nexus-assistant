import type { Config } from '../../config/env.js';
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
  revokeUrl?: string;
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
    revokeUrl: `${base}/oauth/revoke`,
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
        },
      };
    },
  };
}
