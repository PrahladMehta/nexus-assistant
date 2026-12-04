import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { Logger } from '../../core/logging/logger.js';
import type { RequestContext } from '../../core/http/request-context.js';
import { SYSTEM_CONTEXT } from '../../core/http/request-context.js';
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../core/errors/app-error.js';
import type { SecretBox } from '../../core/security/crypto.js';
import { AuditService } from '../audit/audit.service.js';
import {
  integrations,
  oauthStates,
  type IntegrationMetadata,
  type IntegrationRow,
} from './integrations.schema.js';
import type { OAuthProvider, ProviderId, TokenSet } from './oauth-providers.js';
import { NOTION_VERSION } from '../notion/notion.service.js';
import { normalizePageId } from '../notion/notion-blocks.js';

const STATE_TTL_MS = 10 * 60_000;
const REFRESH_SKEW_MS = 60_000;
const HTTP_TIMEOUT_MS = 10_000;
export const ALL_PROVIDERS: { id: ProviderId; label: string }[] = [
  { id: 'notion', label: 'Notion' },
  { id: 'google', label: 'Google (Gmail & Calendar)' },
];

export interface IntegrationView {
  provider: ProviderId;
  label: string;
  /** Server has OAuth credentials for this provider. */
  available: boolean;
  status: 'connected' | 'not_connected' | 'error' | 'revoked';
  account: string | null;
  scopes: string[];
  connectedAt: string | null;
  /** Attached from server config (.env); disconnecting in the app would not stick. */
  viaEnv: boolean;
  settings: {
    defaultParentPageId?: string;
    /** Notion: the Jarvis folder — the only page (and its contents) Jarvis may use. */
    rootPage?: { id: string; title: string | null };
  };
  lastError: string | null;
}

export class IntegrationNotConnectedError extends AppError {
  constructor(provider: string, detail = 'is not connected') {
    super(
      'INTEGRATION_NOT_CONNECTED',
      `${provider} ${detail}. Connect it in settings and try again.`,
    );
  }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();
const aad = (userId: string, provider: string, kind: 'access' | 'refresh' | 'pkce') =>
  `${userId}:${provider}:${kind}`;

/**
 * OAuth connections and the token vault. Tokens are encrypted at rest, refreshed
 * transparently, and never leave the server (not to the client, the LLM, or logs).
 */
export class IntegrationsService {
  private readonly providers = new Map<ProviderId, OAuthProvider>();

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly box: SecretBox,
    private readonly opts: {
      callbackBaseUrl: string;
      allowedReturnOrigins: string[];
      fetchFn?: typeof fetch;
    },
  ) {}

  registerProvider(provider: OAuthProvider): this {
    this.providers.set(provider.id, provider);
    return this;
  }

  private provider(id: ProviderId): OAuthProvider {
    const p = this.providers.get(id);
    if (!p)
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        `${id} integration is not configured on this server`,
      );
    return p;
  }

  redirectUri(id: ProviderId): string {
    return `${this.opts.callbackBaseUrl}/${id}/callback`;
  }

  private get fetchFn(): typeof fetch {
    return this.opts.fetchFn ?? fetch;
  }

  // ── read ────────────────────────────────────────────────────────
  async list(userId: string): Promise<IntegrationView[]> {
    const rows = await this.db.select().from(integrations).where(eq(integrations.userId, userId));
    return ALL_PROVIDERS.map(({ id, label }) => {
      const row = rows.find((r) => r.provider === id);
      return {
        provider: id,
        label,
        available: this.providers.has(id),
        status: !row ? 'not_connected' : row.status === 'active' ? 'connected' : row.status,
        account: row?.status === 'active' ? row.externalAccountLabel : null,
        scopes: row?.scopes ?? [],
        connectedAt: row?.connectedAt.toISOString() ?? null,
        viaEnv: row?.status === 'active' && row.metadata.source === 'env',
        settings: {
          ...(row?.metadata.defaultParentPageId
            ? { defaultParentPageId: row.metadata.defaultParentPageId }
            : {}),
          ...(row?.metadata.rootPageId
            ? {
                rootPage: {
                  id: row.metadata.rootPageId,
                  title: row.metadata.rootPageTitle ?? null,
                },
              }
            : {}),
        },
        lastError: row?.status === 'error' ? (row.lastError?.message ?? null) : null,
      };
    });
  }

  async connected(userId: string): Promise<ReadonlySet<ProviderId>> {
    const rows = await this.db
      .select({ provider: integrations.provider })
      .from(integrations)
      .where(and(eq(integrations.userId, userId), eq(integrations.status, 'active')));
    return new Set(rows.map((r) => r.provider));
  }

  async metadata(userId: string, provider: ProviderId): Promise<IntegrationMetadata> {
    const row = await this.row(userId, provider);
    if (!row || row.status !== 'active')
      throw new IntegrationNotConnectedError(this.labelOf(provider));
    return row.metadata;
  }

  // ── connect ─────────────────────────────────────────────────────
  async startConnect(userId: string, providerId: ProviderId, returnTo: string | undefined) {
    const provider = this.provider(providerId);
    const safeReturnTo = returnTo ? this.validateReturnTo(returnTo) : null;
    const state = randomBytes(32).toString('base64url');
    const verifier = provider.usePkce ? randomBytes(48).toString('base64url') : null;
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + STATE_TTL_MS);
    const enc = verifier ? this.box.encrypt(verifier, aad(userId, providerId, 'pkce')) : null;
    await this.db.insert(oauthStates).values({
      userId,
      provider: providerId,
      stateHash: sha256(state),
      codeVerifierEnc: enc?.data ?? null,
      keyVersion: enc?.keyVersion ?? null,
      returnTo: safeReturnTo,
      expiresAt,
      createdAt: now,
    });

    const url = new URL(provider.authorizeUrl);
    url.searchParams.set('client_id', provider.clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', this.redirectUri(providerId));
    url.searchParams.set('state', state);
    if (provider.scopes.length) url.searchParams.set('scope', provider.scopes.join(' '));
    if (verifier) {
      url.searchParams.set(
        'code_challenge',
        createHash('sha256').update(verifier).digest('base64url'),
      );
      url.searchParams.set('code_challenge_method', 'S256');
    }
    for (const [k, v] of Object.entries(provider.extraAuthorizeParams)) url.searchParams.set(k, v);
    return { authorizeUrl: url.toString(), expiresAt: expiresAt.toISOString() };
  }

  /** Only same-origin destinations we serve (frontend origins or our own) are allowed. */
  private validateReturnTo(returnTo: string): string {
    let url: URL;
    try {
      url = new URL(returnTo);
    } catch {
      throw new ValidationError('returnTo must be an absolute URL');
    }
    if (!this.opts.allowedReturnOrigins.includes(url.origin)) {
      throw new ValidationError('returnTo must point to an allowed application origin');
    }
    return url.toString();
  }

  async handleCallback(
    userId: string,
    providerId: ProviderId,
    params: { code?: string; state?: string; error?: string },
    ctx: RequestContext,
  ): Promise<{
    status: 'connected' | 'denied';
    returnTo: string | null;
    integration?: IntegrationView;
  }> {
    const provider = this.provider(providerId);
    if (!params.state) throw new ValidationError('Missing OAuth state');
    const now = this.clock.now();

    // One-time use: consume atomically; replay or expiry yields no row.
    const [state] = await this.db
      .update(oauthStates)
      .set({ consumedAt: now })
      .where(
        and(
          eq(oauthStates.stateHash, sha256(params.state)),
          isNull(oauthStates.consumedAt),
          gt(oauthStates.expiresAt, now),
        ),
      )
      .returning();
    if (!state)
      throw new ValidationError(
        'This connection link is invalid, expired or already used. Please start again.',
      );
    if (state.userId !== userId) {
      await this.audit(userId, 'integration.state_mismatch', providerId, ctx, {});
      throw new ForbiddenError('This connection was started by a different account');
    }
    if (state.provider !== providerId)
      throw new ValidationError('OAuth state does not match this provider');

    if (params.error || !params.code) {
      await this.audit(userId, 'integration.connect_denied', providerId, ctx, {
        error: params.error ?? 'missing_code',
      });
      return { status: 'denied', returnTo: state.returnTo };
    }

    const verifier =
      state.codeVerifierEnc && state.keyVersion
        ? this.box.decrypt(state.codeVerifierEnc, state.keyVersion, aad(userId, providerId, 'pkce'))
        : undefined;
    const tokens = await this.tokenRequest(provider, {
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: this.redirectUri(providerId),
      ...(verifier ? { code_verifier: verifier } : {}),
    });
    // Marked as an app connection, so the personal .env setup never overwrites it.
    await this.store(
      userId,
      provider,
      { ...tokens, metadata: { ...tokens.metadata, source: 'oauth' } },
      { connecting: true },
    );
    await this.audit(userId, 'integration.connected', providerId, ctx, {
      account: tokens.externalAccountLabel ?? null,
    });
    const view = (await this.list(userId)).find((v) => v.provider === providerId);
    return { status: 'connected', returnTo: state.returnTo, integration: view };
  }

  // ── tokens ──────────────────────────────────────────────────────
  /** A valid access token for server-side API calls; refreshes when about to expire. */
  async accessToken(userId: string, providerId: ProviderId): Promise<string> {
    const row = await this.row(userId, providerId);
    if (!row || row.status !== 'active' || !row.accessTokenEnc || !row.tokenKeyVersion) {
      throw new IntegrationNotConnectedError(this.labelOf(providerId));
    }
    const now = this.clock.now();
    const expiring =
      row.tokenExpiresAt && row.tokenExpiresAt.getTime() - REFRESH_SKEW_MS <= now.getTime();
    if (expiring && row.refreshTokenEnc) return this.refresh(userId, providerId);
    if (expiring)
      throw new IntegrationNotConnectedError(this.labelOf(providerId), 'access has expired');

    const token = this.box.decrypt(
      row.accessTokenEnc,
      row.tokenKeyVersion,
      aad(userId, providerId, 'access'),
    );
    if (this.box.needsRotation(row.tokenKeyVersion)) await this.reencrypt(row);
    return token;
  }

  /** Called when the provider rejects our token (401): the user must reconnect. */
  async markAuthFailed(userId: string, providerId: ProviderId, message: string): Promise<void> {
    const now = this.clock.now();
    await this.db
      .update(integrations)
      .set({ status: 'error', lastError: { message, at: now.toISOString() }, updatedAt: now })
      .where(and(eq(integrations.userId, userId), eq(integrations.provider, providerId)));
  }

  private async refresh(userId: string, providerId: ProviderId): Promise<string> {
    const provider = this.provider(providerId);
    let rejectedByProvider = false;
    try {
      return await this.db.transaction(async (tx) => {
        // Lock so concurrent requests don't refresh twice (and invalidate each other's tokens).
        const [row] = await tx
          .select()
          .from(integrations)
          .where(and(eq(integrations.userId, userId), eq(integrations.provider, providerId)))
          .for('update');
        if (!row || row.status !== 'active' || !row.tokenKeyVersion) {
          throw new IntegrationNotConnectedError(provider.label);
        }
        const now = this.clock.now();
        if (
          row.tokenExpiresAt &&
          row.tokenExpiresAt.getTime() - REFRESH_SKEW_MS > now.getTime() &&
          row.accessTokenEnc
        ) {
          // Another request refreshed while we waited for the lock.
          return this.box.decrypt(
            row.accessTokenEnc,
            row.tokenKeyVersion,
            aad(userId, providerId, 'access'),
          );
        }
        const refreshToken = this.box.decrypt(
          row.refreshTokenEnc!,
          row.tokenKeyVersion,
          aad(userId, providerId, 'refresh'),
        );
        const tokens = await this.tokenRequest(provider, {
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }).catch((err: unknown) => {
          rejectedByProvider = err instanceof AppError && err.code === 'INTEGRATION_NOT_CONNECTED';
          throw err;
        });
        await this.store(
          userId,
          provider,
          { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken },
          { tx, refreshed: true },
        );
        return tokens.accessToken;
      });
    } catch (err) {
      // Recorded after the transaction rolled back, so the status change sticks.
      if (rejectedByProvider) {
        await this.markAuthFailed(userId, providerId, 'Refresh rejected; reconnect required');
      }
      throw err;
    }
  }

  private async tokenRequest(
    provider: OAuthProvider,
    params: Record<string, string>,
  ): Promise<TokenSet> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const body: Record<string, string> = { ...params };
    if (provider.tokenAuth === 'basic') {
      headers.authorization = `Basic ${Buffer.from(`${provider.clientId}:${provider.clientSecret}`).toString('base64')}`;
    } else {
      body.client_id = provider.clientId;
      body.client_secret = provider.clientSecret;
    }
    headers['content-type'] =
      provider.tokenBodyFormat === 'json'
        ? 'application/json'
        : 'application/x-www-form-urlencoded';
    let res: Response;
    try {
      res = await this.fetchFn(provider.tokenUrl, {
        method: 'POST',
        headers,
        body:
          provider.tokenBodyFormat === 'json'
            ? JSON.stringify(body)
            : new URLSearchParams(body).toString(),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      this.logger.warn({ err, provider: provider.id }, 'token endpoint unreachable');
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        `Could not reach ${provider.label}. Please try again.`,
      );
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      // Never log token response bodies; the error code is enough.
      this.logger.warn(
        { provider: provider.id, status: res.status, error: json.error },
        'token request rejected',
      );
      if (res.status === 400 || res.status === 401) {
        throw new IntegrationNotConnectedError(provider.label, 'rejected the authorization');
      }
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        `${provider.label} is unavailable right now. Please try again.`,
      );
    }
    try {
      return provider.parseTokenResponse(json);
    } catch (err) {
      this.logger.error({ err, provider: provider.id }, 'unexpected token response');
      throw new AppError('SERVICE_UNAVAILABLE', `Unexpected response from ${provider.label}`);
    }
  }

  private async store(
    userId: string,
    provider: Pick<OAuthProvider, 'id' | 'scopes'>,
    tokens: TokenSet,
    opts: {
      tx?: Parameters<Parameters<Database['transaction']>[0]>[0];
      connecting?: boolean;
      refreshed?: boolean;
    },
  ): Promise<void> {
    const exec = opts.tx ?? this.db;
    const now = this.clock.now();
    const access = this.box.encrypt(tokens.accessToken, aad(userId, provider.id, 'access'));
    const refresh = tokens.refreshToken
      ? this.box.encrypt(tokens.refreshToken, aad(userId, provider.id, 'refresh'))
      : null;
    const values = {
      status: 'active' as const,
      accessTokenEnc: access.data,
      refreshTokenEnc: refresh?.data ?? null,
      tokenKeyVersion: access.keyVersion,
      tokenExpiresAt: tokens.expiresInSec
        ? new Date(now.getTime() + tokens.expiresInSec * 1000)
        : null,
      lastError: null,
      updatedAt: now,
      ...(opts.refreshed ? { lastRefreshedAt: now } : {}),
    };
    if (opts.connecting) {
      await exec
        .insert(integrations)
        .values({
          userId,
          provider: provider.id,
          ...values,
          scopes: tokens.scopes ?? provider.scopes,
          externalAccountId: tokens.externalAccountId ?? null,
          externalAccountLabel: tokens.externalAccountLabel ?? null,
          metadata: tokens.metadata ?? {},
          connectedAt: now,
        })
        .onConflictDoUpdate({
          target: [integrations.userId, integrations.provider],
          set: {
            ...values,
            scopes: tokens.scopes ?? provider.scopes,
            externalAccountId: tokens.externalAccountId ?? null,
            externalAccountLabel: tokens.externalAccountLabel ?? null,
            // Keep user settings (e.g. default Notion parent) across reconnects.
            metadata: sql`${integrations.metadata} || ${JSON.stringify(tokens.metadata ?? {})}::jsonb`,
            connectedAt: now,
          },
        });
    } else {
      await exec
        .update(integrations)
        .set(values)
        .where(and(eq(integrations.userId, userId), eq(integrations.provider, provider.id)));
    }
  }

  private async reencrypt(row: IntegrationRow): Promise<void> {
    const access = this.box.decrypt(
      row.accessTokenEnc!,
      row.tokenKeyVersion!,
      aad(row.userId, row.provider, 'access'),
    );
    const refresh = row.refreshTokenEnc
      ? this.box.decrypt(
          row.refreshTokenEnc,
          row.tokenKeyVersion!,
          aad(row.userId, row.provider, 'refresh'),
        )
      : null;
    const a = this.box.encrypt(access, aad(row.userId, row.provider, 'access'));
    await this.db
      .update(integrations)
      .set({
        accessTokenEnc: a.data,
        refreshTokenEnc: refresh
          ? this.box.encrypt(refresh, aad(row.userId, row.provider, 'refresh')).data
          : null,
        tokenKeyVersion: a.keyVersion,
      })
      .where(eq(integrations.id, row.id));
  }

  // ── manage ──────────────────────────────────────────────────────
  async disconnect(userId: string, providerId: ProviderId, ctx: RequestContext): Promise<void> {
    const row = await this.row(userId, providerId);
    if (!row || row.status === 'revoked')
      throw new NotFoundError(`${this.labelOf(providerId)} connection`);
    const provider = this.providers.get(providerId);
    if (provider?.revoke && row.accessTokenEnc && row.tokenKeyVersion) {
      // Best effort: the local tokens are wiped regardless. Revoke the refresh token when
      // there is one (Google then invalidates the whole grant).
      try {
        const token = row.refreshTokenEnc
          ? this.box.decrypt(
              row.refreshTokenEnc,
              row.tokenKeyVersion,
              aad(userId, providerId, 'refresh'),
            )
          : this.box.decrypt(
              row.accessTokenEnc,
              row.tokenKeyVersion,
              aad(userId, providerId, 'access'),
            );
        await provider.revoke(token, this.fetchFn, AbortSignal.timeout(HTTP_TIMEOUT_MS));
      } catch (err) {
        this.logger.warn({ err, provider: providerId }, 'provider token revocation failed');
      }
    }
    const now = this.clock.now();
    await this.db
      .update(integrations)
      .set({
        status: 'revoked',
        accessTokenEnc: null,
        refreshTokenEnc: null,
        tokenExpiresAt: null,
        updatedAt: now,
      })
      .where(eq(integrations.id, row.id));
    await this.audit(userId, 'integration.disconnected', providerId, ctx, {});
  }

  async updateSettings(
    userId: string,
    providerId: ProviderId,
    patch: {
      defaultParentPageId?: string | null;
      /** Notion: the Jarvis folder (already verified by the caller). */
      rootPage?: { id: string; title: string | null } | null;
    },
    ctx: RequestContext,
  ) {
    const row = await this.row(userId, providerId);
    if (!row || row.status !== 'active')
      throw new IntegrationNotConnectedError(this.labelOf(providerId));
    const metadata = { ...row.metadata };
    if (patch.defaultParentPageId === null) delete metadata.defaultParentPageId;
    else if (patch.defaultParentPageId) metadata.defaultParentPageId = patch.defaultParentPageId;
    if (patch.rootPage === null) {
      delete metadata.rootPageId;
      delete metadata.rootPageTitle;
    } else if (patch.rootPage) {
      metadata.rootPageId = patch.rootPage.id;
      metadata.rootPageTitle = patch.rootPage.title;
      // The default page for new notes must stay inside the folder; drop a stale one.
      delete metadata.defaultParentPageId;
    }
    await this.db
      .update(integrations)
      .set({ metadata, updatedAt: this.clock.now() })
      .where(eq(integrations.id, row.id));
    await this.audit(userId, 'integration.settings_updated', providerId, ctx, {
      fields: Object.keys(patch),
    });
    return (await this.list(userId)).find((v) => v.provider === providerId)!;
  }

  // ── personal setup (tokens from env) ───────────────────────────
  /**
   * Keeps the stored Notion root page in step with NOTION_ROOT_PAGE: set it to confine Jarvis
   * to that page and its descendants; unset it to lift the restriction.
   */
  private async syncNotionRoot(userId: string, rootInput: string | undefined) {
    const row = await this.row(userId, 'notion');
    if (!row) return;
    const rootPageId = rootInput ? normalizePageId(rootInput) : null;
    if (rootInput && !rootPageId) {
      this.logger.warn('NOTION_ROOT_PAGE is not a Notion page URL or id; ignoring it');
      return;
    }
    if ((row.metadata.rootPageId ?? null) === rootPageId) return;
    const metadata = { ...row.metadata };
    if (rootPageId) metadata.rootPageId = rootPageId;
    else delete metadata.rootPageId;
    await this.db
      .update(integrations)
      .set({ metadata, updatedAt: this.clock.now() })
      .where(eq(integrations.id, row.id));
    await this.audit(userId, 'integration.settings_updated', 'notion', SYSTEM_CONTEXT, {
      fields: ['rootPageId'],
      via: 'env',
    });
  }

  /**
   * Single-user setup: attaches tokens from env (NOTION_TOKEN, GOOGLE_REFRESH_TOKEN) to one
   * account, stored like any OAuth connection (encrypted, refreshable, visible to tools).
   * Idempotent: a provider whose stored token already matches is left alone.
   */
  async connectFromEnv(
    userId: string,
    src: {
      notionToken?: string;
      notionRootPage?: string;
      googleRefreshToken?: string;
      notionApiBaseUrl: string;
    },
  ): Promise<Partial<Record<ProviderId, 'connected' | 'unchanged' | 'failed'>>> {
    const result: Partial<Record<ProviderId, 'connected' | 'unchanged' | 'failed'>> = {};

    const connectedInUi = async (provider: ProviderId) => {
      const row = await this.row(userId, provider);
      return row?.status === 'active' && row.metadata.source !== 'env';
    };

    if (src.notionToken && (await connectedInUi('notion'))) {
      // The user connected Notion themselves; the env token must not replace it.
      this.logger.warn('NOTION_TOKEN ignored: Notion is already connected from the app');
      result.notion = 'unchanged';
    } else if (src.notionToken) {
      if (await this.storedTokenEquals(userId, 'notion', 'access', src.notionToken)) {
        result.notion = 'unchanged';
      } else {
        const me = await this.notionBotInfo(src.notionToken, src.notionApiBaseUrl);
        if (me) {
          await this.store(
            userId,
            { id: 'notion', scopes: [] },
            {
              accessToken: src.notionToken,
              externalAccountId: me.workspaceId ?? me.botId,
              externalAccountLabel: me.workspaceName ?? me.name,
              metadata: { workspaceName: me.workspaceName, botId: me.botId, source: 'env' },
            },
            { connecting: true },
          );
          await this.audit(userId, 'integration.connected', 'notion', SYSTEM_CONTEXT, {
            via: 'env',
          });
          result.notion = 'connected';
        } else {
          result.notion = 'failed';
        }
      }
      if (result.notion !== 'failed') await this.syncNotionRoot(userId, src.notionRootPage);
    }

    if (src.googleRefreshToken && (await connectedInUi('google'))) {
      this.logger.warn('GOOGLE_REFRESH_TOKEN ignored: Google is already connected from the app');
      result.google = 'unchanged';
    } else if (src.googleRefreshToken) {
      const provider = this.providers.get('google');
      if (!provider) {
        this.logger.warn('GOOGLE_REFRESH_TOKEN is set but GOOGLE_CLIENT_ID/SECRET are not');
        result.google = 'failed';
      } else if (
        await this.storedTokenEquals(userId, 'google', 'refresh', src.googleRefreshToken)
      ) {
        result.google = 'unchanged';
      } else {
        try {
          const tokens = await this.tokenRequest(provider, {
            grant_type: 'refresh_token',
            refresh_token: src.googleRefreshToken,
          });
          await this.store(
            userId,
            provider,
            {
              ...tokens,
              refreshToken: src.googleRefreshToken,
              metadata: { ...tokens.metadata, source: 'env' },
            },
            { connecting: true },
          );
          await this.audit(userId, 'integration.connected', 'google', SYSTEM_CONTEXT, {
            via: 'env',
          });
          result.google = 'connected';
        } catch (err) {
          this.logger.warn({ err }, 'GOOGLE_REFRESH_TOKEN was rejected by Google');
          result.google = 'failed';
        }
      }
    }
    return result;
  }

  private async storedTokenEquals(
    userId: string,
    providerId: ProviderId,
    kind: 'access' | 'refresh',
    token: string,
  ): Promise<boolean> {
    const row = await this.row(userId, providerId);
    const enc = kind === 'access' ? row?.accessTokenEnc : row?.refreshTokenEnc;
    if (!row || row.status !== 'active' || !enc || !row.tokenKeyVersion) return false;
    try {
      return this.box.decrypt(enc, row.tokenKeyVersion, aad(userId, providerId, kind)) === token;
    } catch {
      return false;
    }
  }

  /** Validates a Notion internal-integration token and reads its workspace. */
  private async notionBotInfo(
    token: string,
    baseUrl: string,
  ): Promise<{
    name?: string;
    botId?: string;
    workspaceId?: string;
    workspaceName?: string;
  } | null> {
    try {
      const res = await this.fetchFn(`${baseUrl.replace(/\/$/, '')}/users/me`, {
        headers: { authorization: `Bearer ${token}`, 'notion-version': NOTION_VERSION },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!res.ok) {
        this.logger.warn({ status: res.status }, 'NOTION_TOKEN was rejected by Notion');
        return null;
      }
      const json = (await res.json()) as {
        id?: string;
        name?: string;
        bot?: { workspace_name?: string; workspace_id?: string };
      };
      return {
        name: json.name,
        botId: json.id,
        workspaceId: json.bot?.workspace_id,
        workspaceName: json.bot?.workspace_name,
      };
    } catch (err) {
      this.logger.warn({ err }, 'could not reach Notion to check NOTION_TOKEN');
      return null;
    }
  }

  /** Test/ops helper: store tokens directly (e.g. seeding a connection in tests). */
  async connectWithTokens(userId: string, providerId: ProviderId, tokens: TokenSet): Promise<void> {
    await this.store(userId, this.provider(providerId), tokens, { connecting: true });
    await this.audit(userId, 'integration.connected', providerId, SYSTEM_CONTEXT, {
      via: 'direct',
    });
  }

  private async row(userId: string, providerId: ProviderId): Promise<IntegrationRow | undefined> {
    const [row] = await this.db
      .select()
      .from(integrations)
      .where(and(eq(integrations.userId, userId), eq(integrations.provider, providerId)))
      .limit(1);
    return row;
  }

  private labelOf(id: ProviderId): string {
    return ALL_PROVIDERS.find((p) => p.id === id)?.label ?? id;
  }

  private async audit(
    userId: string,
    action: string,
    provider: ProviderId,
    ctx: RequestContext,
    metadata: Record<string, unknown>,
  ) {
    await new AuditService(this.db).record(
      {
        userId,
        actorType: 'user',
        action,
        resourceType: 'integration',
        resourceId: provider,
        metadata,
      },
      ctx,
    );
  }
}
