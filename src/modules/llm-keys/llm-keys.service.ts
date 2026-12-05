import { and, eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { RequestContext } from '../../core/http/request-context.js';
import { AppError, NotFoundError, ValidationError } from '../../core/errors/app-error.js';
import type { SecretBox } from '../../core/security/crypto.js';
import { AuditService } from '../audit/audit.service.js';
import { LlmClient, type LlmClientOptions } from '../agent/llm/client.js';
import {
  BYOK_CATALOG,
  BYOK_PROVIDERS,
  byokProvider,
  verifyByokKey,
  type ByokProvider,
  type ByokProviderInfo,
} from '../agent/llm/byok.js';
import { userLlmKeys, type UserLlmKeyRow } from './llm-keys.schema.js';

/** What the API returns for a stored key — never the key itself. */
export interface LlmKeyView {
  provider: ByokProvider;
  label: string;
  keyHint: string;
  plannerModel: string;
  fastModel: string;
  active: boolean;
  updatedAt: string;
}

/** Thrown when a run needs the user's own key and they have not added one. */
export class LlmKeyRequiredError extends AppError {
  constructor() {
    super(
      'CONFLICT',
      'Add your own AI provider API key in Settings → AI provider before using the assistant.',
    );
    this.name = 'LlmKeyRequiredError';
  }
}

const MAX_CACHED_CLIENTS = 500;
const aadFor = (userId: string, provider: ByokProvider) => `${userId}:llm:${provider}`;

export class LlmKeysService {
  /** Built clients, keyed by row id + updatedAt so a changed key or model rebuilds. */
  private readonly clients = new Map<string, LlmClient>();

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly box: SecretBox,
    private readonly opts: {
      /** Options for every per-user client (timeouts, retries, tracing observer). */
      client: Partial<LlmClientOptions>;
      /** Used when the user has no key and keys are not required (e.g. local dev). */
      fallback: LlmClient | null;
      fetchFn?: typeof fetch;
    },
  ) {}

  catalog(): ByokProviderInfo[] {
    return BYOK_PROVIDERS.map((p) => BYOK_CATALOG[p]);
  }

  get required(): boolean {
    return this.opts.fallback === null;
  }

  async list(userId: string): Promise<LlmKeyView[]> {
    const rows = await this.db.select().from(userLlmKeys).where(eq(userLlmKeys.userId, userId));
    return rows
      .sort((a, b) => BYOK_PROVIDERS.indexOf(a.provider) - BYOK_PROVIDERS.indexOf(b.provider))
      .map(view);
  }

  /**
   * Adds or updates the key for a provider. The key (new or kept) and the model names are
   * checked against the provider before anything is stored. The first key becomes active.
   */
  async save(
    userId: string,
    provider: ByokProvider,
    input: { apiKey?: string; plannerModel?: string; fastModel?: string },
    ctx: RequestContext,
  ): Promise<LlmKeyView> {
    const existing = await this.row(userId, provider);
    const apiKey = input.apiKey?.trim() || (existing ? this.decrypt(existing) : undefined);
    if (!apiKey)
      throw new ValidationError('An API key is required', [
        { path: 'apiKey', message: 'Paste your API key' },
      ]);
    const defaults = BYOK_CATALOG[provider].defaults;
    const plannerModel = input.plannerModel?.trim() || existing?.plannerModel || defaults.planner;
    const fastModel = input.fastModel?.trim() || existing?.fastModel || defaults.fast;

    const problem = await verifyByokKey(
      provider,
      apiKey,
      [plannerModel, fastModel],
      this.opts.fetchFn,
    );
    if (problem) throw new ValidationError(problem, [{ path: 'apiKey', message: problem }]);

    const enc = this.box.encrypt(apiKey, aadFor(userId, provider));
    const now = this.clock.now();
    const hasActive = (await this.list(userId)).some((k) => k.active);
    const values = {
      apiKeyEnc: enc.data,
      keyVersion: enc.keyVersion,
      keyHint: apiKey.slice(-4),
      plannerModel,
      fastModel,
      updatedAt: now,
    };
    const [row] = existing
      ? await this.db
          .update(userLlmKeys)
          .set(values)
          .where(eq(userLlmKeys.id, existing.id))
          .returning()
      : await this.db
          .insert(userLlmKeys)
          .values({ userId, provider, ...values, active: !hasActive, createdAt: now })
          .returning();
    await this.audit(userId, existing ? 'llm_key.updated' : 'llm_key.added', provider, ctx, {
      plannerModel,
      fastModel,
      keyChanged: Boolean(input.apiKey),
    });
    return view(row!);
  }

  /** Makes this provider's key the one Jarvis uses. */
  async activate(userId: string, provider: ByokProvider, ctx: RequestContext) {
    const row = await this.row(userId, provider);
    if (!row) throw new NotFoundError('API key');
    await this.db.transaction(async (tx) => {
      await tx
        .update(userLlmKeys)
        .set({ active: false })
        .where(and(eq(userLlmKeys.userId, userId), eq(userLlmKeys.active, true)));
      await tx
        .update(userLlmKeys)
        .set({ active: true, updatedAt: this.clock.now() })
        .where(eq(userLlmKeys.id, row.id));
    });
    await this.audit(userId, 'llm_key.activated', provider, ctx, {});
    return this.list(userId);
  }

  /** Deletes the key; if it was active, another stored key (if any) takes over. */
  async remove(userId: string, provider: ByokProvider, ctx: RequestContext) {
    const row = await this.row(userId, provider);
    if (!row) throw new NotFoundError('API key');
    await this.db.delete(userLlmKeys).where(eq(userLlmKeys.id, row.id));
    if (row.active) {
      const [next] = await this.db
        .select()
        .from(userLlmKeys)
        .where(eq(userLlmKeys.userId, userId))
        .limit(1);
      if (next)
        await this.db.update(userLlmKeys).set({ active: true }).where(eq(userLlmKeys.id, next.id));
    }
    await this.audit(userId, 'llm_key.removed', provider, ctx, {});
    return this.list(userId);
  }

  /**
   * The LLM client for this user's runs: their active key, else the server's client when
   * keys are optional, else LlmKeyRequiredError.
   */
  async clientFor(userId: string): Promise<LlmClient> {
    const [row] = await this.db
      .select()
      .from(userLlmKeys)
      .where(and(eq(userLlmKeys.userId, userId), eq(userLlmKeys.active, true)))
      .limit(1);
    if (!row) {
      if (this.opts.fallback) return this.opts.fallback;
      throw new LlmKeyRequiredError();
    }
    const cacheKey = `${row.id}:${row.updatedAt.getTime()}`;
    let client = this.clients.get(cacheKey);
    if (!client) {
      client = new LlmClient(
        byokProvider(row.provider, this.decrypt(row), this.opts.fetchFn),
        { planner: row.plannerModel, fast: row.fastModel },
        this.opts.client,
      );
      for (const key of this.clients.keys())
        if (key.startsWith(`${row.id}:`)) this.clients.delete(key);
      if (this.clients.size >= MAX_CACHED_CLIENTS)
        this.clients.delete(this.clients.keys().next().value!);
      this.clients.set(cacheKey, client);
    }
    return client;
  }

  private decrypt(row: UserLlmKeyRow): string {
    return this.box.decrypt(row.apiKeyEnc, row.keyVersion, aadFor(row.userId, row.provider));
  }

  private async row(userId: string, provider: ByokProvider) {
    const [row] = await this.db
      .select()
      .from(userLlmKeys)
      .where(and(eq(userLlmKeys.userId, userId), eq(userLlmKeys.provider, provider)))
      .limit(1);
    return row ?? null;
  }

  private async audit(
    userId: string,
    action: string,
    provider: ByokProvider,
    ctx: RequestContext,
    metadata: Record<string, unknown>,
  ) {
    await new AuditService(this.db).record(
      {
        userId,
        actorType: 'user',
        action,
        resourceType: 'llm_key',
        resourceId: provider,
        metadata,
      },
      ctx,
    );
  }
}

function view(row: UserLlmKeyRow): LlmKeyView {
  return {
    provider: row.provider,
    label: BYOK_CATALOG[row.provider].label,
    keyHint: row.keyHint,
    plannerModel: row.plannerModel,
    fastModel: row.fastModel,
    active: row.active,
    updatedAt: row.updatedAt.toISOString(),
  };
}
