import { z } from 'zod';

/**
 * The only place that reads process.env. Each phase adds the variables it uses.
 * Invalid configuration fails fast at boot with a readable message.
 */

const booleanString = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const commaList = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ENV: z.enum(['local', 'test', 'preview', 'production']).default('local'),
  PORT: z.coerce.number().int().positive().default(3000),
  PUBLIC_BASE_URL: z.url(),
  CORS_ORIGINS: commaList,
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: z.coerce.number().int().min(0).optional(),

  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),

  SESSION_ABSOLUTE_TTL_DAYS: z.coerce.number().positive().default(30),
  SESSION_IDLE_TTL_DAYS: z.coerce.number().positive().default(7),
  REGISTRATION_ENABLED: booleanString.default(true),

  LLM_PROVIDER: z.enum(['ollama', 'gemini', 'scripted']).default('ollama'),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  // Bring your own key: each user must add their own AI provider key (default: on, except
  // in tests). "false" lets users without a key fall back to the server's LLM_PROVIDER.
  LLM_REQUIRE_USER_KEY: z.enum(['true', 'false']).optional(),
  OLLAMA_BASE_URL: z.url().default('http://localhost:11434'),
  OLLAMA_PLANNER_MODEL: z.string().min(1).default('qwen3:8b'),
  OLLAMA_FAST_MODEL: z.string().min(1).default('qwen3:8b'),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_BASE_URL: z.url().default('https://generativelanguage.googleapis.com/v1beta'),
  GEMINI_PLANNER_MODEL: z.string().min(1).default('gemini-3.5-flash'),
  GEMINI_FAST_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  // Gemini 3 "thinking" adds seconds per call; `default` leaves the model's own setting.
  GEMINI_PLANNER_THINKING: z.enum(['default', 'minimal', 'low', 'medium', 'high']).default('low'),
  GEMINI_FAST_THINKING: z.enum(['default', 'minimal', 'low', 'medium', 'high']).default('minimal'),
  EMBEDDING_PROVIDER: z.enum(['ollama', 'gemini', 'scripted']).default('ollama'),
  OLLAMA_EMBED_MODEL: z.string().min(1).default('nomic-embed-text'),
  GEMINI_EMBED_MODEL: z.string().min(1).default('gemini-embedding-001'),

  JOB_DISPATCHER: z.enum(['inline', 'qstash']).default('inline'),
  QSTASH_URL: z.url().default('https://qstash.upstash.io'),
  QSTASH_TOKEN: z.string().optional(),
  QSTASH_CURRENT_SIGNING_KEY: z.string().optional(),
  QSTASH_NEXT_SIGNING_KEY: z.string().optional(),

  ENCRYPTION_KEYS: z.string().min(1, 'ENCRYPTION_KEYS is required (see .env.example)'),
  ENCRYPTION_KEY_CURRENT: z.string().min(1).default('v1'),
  NOTION_CLIENT_ID: z.string().optional(),
  NOTION_CLIENT_SECRET: z.string().optional(),
  NOTION_API_BASE_URL: z.url().default('https://api.notion.com/v1'),
  NOTION_WEBHOOK_VERIFICATION_TOKEN: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  // Personal setup: tokens from env attached to one account at startup (no Connect flow).
  OWNER_EMAIL: z.preprocess((v) => (v === '' ? undefined : v), z.email().optional()),
  NOTION_TOKEN: z.string().optional(),
  // The one Notion page (URL or id) Jarvis may use: it reads and writes only this page and
  // what is inside it. Everything else shared with the integration is off-limits.
  NOTION_ROOT_PAGE: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .refine((v) => /[0-9a-f]{32}(?:[?#].*)?$/i.test(v.replace(/-/g, '')), {
        message: 'NOTION_ROOT_PAGE must be a Notion page URL or id',
      })
      .optional(),
  ),
  GOOGLE_REFRESH_TOKEN: z.string().optional(),

  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
  OTEL_SERVICE_NAME: z.string().default('jarvis-api'),
  LANGFUSE_PUBLIC_KEY: z.string().optional(),
  LANGFUSE_SECRET_KEY: z.string().optional(),
  LANGFUSE_BASE_URL: z.url().default('https://cloud.langfuse.com'),

  AGENT_MAX_PLAN_ITERATIONS: z.coerce.number().int().min(1).max(20).default(5),
  AGENT_MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(100).default(20),
  AGENT_MAX_STEPS_PER_PLAN: z.coerce.number().int().min(1).max(20).default(10),
  AGENT_MAX_PARALLEL: z.coerce.number().int().min(1).max(10).default(3),
  AGENT_TOOL_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  AGENT_INLINE_BUDGET_MS: z.coerce.number().int().positive().default(45_000),
  AGENT_CONTINUATION_BUDGET_MS: z.coerce.number().int().positive().default(240_000),
  AGENT_RUN_DEADLINE_MS: z.coerce.number().int().positive().default(600_000),
  AGENT_APPROVAL_TTL_HOURS: z.coerce.number().positive().default(24),
  AGENT_CONFIRMATION_TTL_HOURS: z.coerce.number().positive().default(1),
  AGENT_HISTORY_BUDGET_TOKENS: z.coerce.number().int().positive().default(6_000),

  // Present only on Vercel
  VERCEL: z.string().optional(),
  VERCEL_ENV: z.enum(['production', 'preview', 'development']).optional(),
});

export type Env = z.infer<typeof EnvSchema>;

export type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export type LlmConfig =
  | {
      provider: 'ollama';
      timeoutMs: number;
      maxRetries: number;
      baseUrl: string;
      models: { planner: string; fast: string };
    }
  | {
      provider: 'gemini';
      timeoutMs: number;
      maxRetries: number;
      baseUrl: string;
      apiKey: string;
      models: { planner: string; fast: string };
      /** Gemini thinkingLevel per model name (omitted = model default). */
      thinking?: Record<string, GeminiThinkingLevel>;
    }
  | {
      provider: 'scripted';
      timeoutMs: number;
      maxRetries: number;
      models: { planner: string; fast: string };
    };

function buildLlmConfig(env: Env): LlmConfig {
  const common = { timeoutMs: env.LLM_TIMEOUT_MS, maxRetries: env.LLM_MAX_RETRIES };
  switch (env.LLM_PROVIDER) {
    case 'gemini':
      if (!env.GEMINI_API_KEY)
        throw new Error(
          'Invalid environment configuration:\n  - GEMINI_API_KEY is required when LLM_PROVIDER=gemini',
        );
      return {
        provider: 'gemini',
        ...common,
        baseUrl: env.GEMINI_BASE_URL,
        apiKey: env.GEMINI_API_KEY,
        models: { planner: env.GEMINI_PLANNER_MODEL, fast: env.GEMINI_FAST_MODEL },
        thinking: Object.fromEntries(
          [
            [env.GEMINI_FAST_MODEL, env.GEMINI_FAST_THINKING],
            // Planner last: if both roles use the same model, the planner's level wins.
            [env.GEMINI_PLANNER_MODEL, env.GEMINI_PLANNER_THINKING],
          ].filter(([, level]) => level !== 'default'),
        ) as Record<string, GeminiThinkingLevel>,
      };
    case 'scripted':
      if (env.APP_ENV !== 'test')
        throw new Error(
          'Invalid environment configuration:\n  - LLM_PROVIDER=scripted is only allowed when APP_ENV=test',
        );
      return {
        provider: 'scripted',
        ...common,
        models: { planner: 'scripted-planner', fast: 'scripted-fast' },
      };
    default:
      return {
        provider: 'ollama',
        ...common,
        baseUrl: env.OLLAMA_BASE_URL,
        models: { planner: env.OLLAMA_PLANNER_MODEL, fast: env.OLLAMA_FAST_MODEL },
      };
  }
}

export type JobsConfig = {
  webhookUrl: string;
  signingKeys: { current: string; next: string } | null;
} & ({ dispatcher: 'inline' } | { dispatcher: 'qstash'; qstash: { url: string; token: string } });

function buildJobsConfig(env: Env, publicBaseUrl: string): JobsConfig {
  const webhookUrl = `${publicBaseUrl}/api/webhooks/qstash`;
  const problems: string[] = [];
  const deployed = env.APP_ENV === 'preview' || env.APP_ENV === 'production';
  const hasKeys = Boolean(env.QSTASH_CURRENT_SIGNING_KEY && env.QSTASH_NEXT_SIGNING_KEY);
  if (deployed && env.JOB_DISPATCHER !== 'qstash') {
    problems.push('JOB_DISPATCHER must be qstash in deployed environments (no in-process timers)');
  }
  if (env.JOB_DISPATCHER === 'qstash') {
    if (!env.QSTASH_TOKEN) problems.push('QSTASH_TOKEN is required when JOB_DISPATCHER=qstash');
    if (!hasKeys) {
      problems.push(
        'QSTASH_CURRENT_SIGNING_KEY and QSTASH_NEXT_SIGNING_KEY are required when JOB_DISPATCHER=qstash',
      );
    }
  }
  if (problems.length) {
    const list = problems.map((p) => `  - ${p}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${list}`);
  }
  const signingKeys = hasKeys
    ? { current: env.QSTASH_CURRENT_SIGNING_KEY!, next: env.QSTASH_NEXT_SIGNING_KEY! }
    : null;
  return env.JOB_DISPATCHER === 'qstash'
    ? {
        dispatcher: 'qstash',
        webhookUrl,
        signingKeys,
        qstash: { url: env.QSTASH_URL, token: env.QSTASH_TOKEN! },
      }
    : { dispatcher: 'inline', webhookUrl, signingKeys };
}

export interface AgentConfig {
  maxPlanIterations: number;
  maxToolCalls: number;
  maxStepsPerPlan: number;
  maxParallel: number;
  toolTimeoutMs: number;
  inlineBudgetMs: number;
  continuationBudgetMs: number;
  runDeadlineMs: number;
  approvalTtlMs: number;
  confirmationTtlMs: number;
  historyBudgetTokens: number;
  /** Single-executor lease on a run; must exceed the longest tool/LLM call. */
  leaseMs: number;
}

export interface Config {
  nodeEnv: Env['NODE_ENV'];
  appEnv: Env['APP_ENV'];
  port: number;
  publicBaseUrl: string;
  corsOrigins: string[];
  logLevel: Env['LOG_LEVEL'];
  trustProxy: number | false;
  isVercel: boolean;
  database: { url: string; poolMax: number };
  llm: LlmConfig;
  /** Users must bring their own AI provider key; otherwise the server LLM is a fallback. */
  llmRequireUserKey: boolean;
  embeddings: { provider: 'ollama' | 'gemini' | 'scripted'; model: string };
  jobs: JobsConfig;
  agent: AgentConfig;
  observability: {
    otlpEndpoint?: string;
    otlpHeaders: Record<string, string>;
    serviceName: string;
    langfuse: { baseUrl: string; publicKey: string; secretKey: string } | null;
  };
  encryption: { keys: string; current: string };
  integrations: {
    notion: { clientId: string; clientSecret: string; apiBaseUrl: string } | null;
    google: { clientId: string; clientSecret: string } | null;
    /** Verifies X-Notion-Signature on Notion webhook events. */
    notionWebhookToken?: string;
    /** OAuth redirect URI per provider: <callbackBaseUrl>/<provider>/callback */
    callbackBaseUrl: string;
    /** Personal setup: env tokens attached to OWNER_EMAIL's account at startup. */
    personal: {
      ownerEmail: string;
      notionApiBaseUrl: string;
      notionToken?: string;
      /** The only Notion page (and its descendants) Jarvis may read or write. */
      notionRootPage?: string;
      googleRefreshToken?: string;
    } | null;
  };
  auth: {
    absoluteTtlMs: number;
    idleTtlMs: number;
    registrationEnabled: boolean;
    cookieName: string;
    cookieSecure: boolean;
  };
  rateLimits: {
    login: { limit: number; windowSec: number };
    loginPerIp: { limit: number; windowSec: number };
    register: { limit: number; windowSec: number };
    api: { limit: number; windowSec: number };
    agentRun: { limit: number; windowSec: number };
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function parseEnv(source: Record<string, string | undefined> = process.env): Env {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return result.data;
}

/**
 * Guards against mixing environments, e.g. a preview deployment pointed at
 * production config, or production running over plain HTTP.
 */
export function assertEnvironmentIsolation(env: Env): void {
  const problems: string[] = [];
  const deployed = env.APP_ENV === 'preview' || env.APP_ENV === 'production';

  if (env.VERCEL_ENV) {
    const expected = env.VERCEL_ENV === 'development' ? 'local' : env.VERCEL_ENV;
    if (env.APP_ENV !== expected) {
      problems.push(`APP_ENV=${env.APP_ENV} does not match VERCEL_ENV=${env.VERCEL_ENV}`);
    }
  }
  if (deployed) {
    if (env.NODE_ENV !== 'production')
      problems.push(`APP_ENV=${env.APP_ENV} requires NODE_ENV=production`);
    if (!env.PUBLIC_BASE_URL.startsWith('https://'))
      problems.push('PUBLIC_BASE_URL must be https in deployed environments');
    if (/localhost|127\.0\.0\.1/.test(env.DATABASE_URL))
      problems.push('DATABASE_URL points at localhost in a deployed environment');
  }
  if (env.APP_ENV === 'test' && env.NODE_ENV !== 'test') {
    problems.push('APP_ENV=test requires NODE_ENV=test');
  }
  if (problems.length) {
    throw new Error(
      `Environment isolation check failed:\n${problems.map((p) => `  - ${p}`).join('\n')}`,
    );
  }
}

export function buildConfig(env: Env): Config {
  assertEnvironmentIsolation(env);
  const cookieSecure = env.APP_ENV === 'preview' || env.APP_ENV === 'production';
  const isVercel = Boolean(env.VERCEL);
  return {
    nodeEnv: env.NODE_ENV,
    appEnv: env.APP_ENV,
    port: env.PORT,
    publicBaseUrl: env.PUBLIC_BASE_URL.replace(/\/$/, ''),
    corsOrigins: env.CORS_ORIGINS,
    logLevel: env.LOG_LEVEL,
    trustProxy: env.TRUST_PROXY ?? (isVercel ? 1 : false),
    isVercel,
    database: { url: env.DATABASE_URL, poolMax: env.DATABASE_POOL_MAX },
    llm: buildLlmConfig(env),
    llmRequireUserKey: env.LLM_REQUIRE_USER_KEY
      ? env.LLM_REQUIRE_USER_KEY === 'true'
      : env.APP_ENV !== 'test',
    embeddings: {
      provider: env.EMBEDDING_PROVIDER,
      model:
        env.EMBEDDING_PROVIDER === 'gemini'
          ? env.GEMINI_EMBED_MODEL
          : env.EMBEDDING_PROVIDER === 'scripted'
            ? 'scripted-embed'
            : env.OLLAMA_EMBED_MODEL,
    },
    jobs: buildJobsConfig(env, env.PUBLIC_BASE_URL.replace(/\/$/, '')),
    encryption: { keys: env.ENCRYPTION_KEYS, current: env.ENCRYPTION_KEY_CURRENT },
    integrations: {
      notion:
        env.NOTION_CLIENT_ID && env.NOTION_CLIENT_SECRET
          ? {
              clientId: env.NOTION_CLIENT_ID,
              clientSecret: env.NOTION_CLIENT_SECRET,
              apiBaseUrl: env.NOTION_API_BASE_URL,
            }
          : null,
      notionWebhookToken: env.NOTION_WEBHOOK_VERIFICATION_TOKEN,
      google:
        env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
          ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }
          : null,
      callbackBaseUrl: `${env.PUBLIC_BASE_URL.replace(/\/$/, '')}/api/integrations`,
      personal:
        env.OWNER_EMAIL && (env.NOTION_TOKEN || env.GOOGLE_REFRESH_TOKEN)
          ? {
              ownerEmail: env.OWNER_EMAIL.trim().toLowerCase(),
              notionApiBaseUrl: env.NOTION_API_BASE_URL,
              notionToken: env.NOTION_TOKEN,
              notionRootPage: env.NOTION_ROOT_PAGE,
              googleRefreshToken: env.GOOGLE_REFRESH_TOKEN,
            }
          : null,
    },
    observability: {
      otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
      otlpHeaders: Object.fromEntries(
        (env.OTEL_EXPORTER_OTLP_HEADERS ?? '')
          .split(',')
          .map((pair) => pair.split('=').map((s) => s.trim()))
          .filter((kv): kv is [string, string] => kv.length === 2 && Boolean(kv[0])),
      ),
      serviceName: env.OTEL_SERVICE_NAME,
      langfuse:
        env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY
          ? {
              baseUrl: env.LANGFUSE_BASE_URL,
              publicKey: env.LANGFUSE_PUBLIC_KEY,
              secretKey: env.LANGFUSE_SECRET_KEY,
            }
          : null,
    },
    agent: {
      maxPlanIterations: env.AGENT_MAX_PLAN_ITERATIONS,
      maxToolCalls: env.AGENT_MAX_TOOL_CALLS,
      maxStepsPerPlan: env.AGENT_MAX_STEPS_PER_PLAN,
      maxParallel: env.AGENT_MAX_PARALLEL,
      toolTimeoutMs: env.AGENT_TOOL_TIMEOUT_MS,
      inlineBudgetMs: env.AGENT_INLINE_BUDGET_MS,
      continuationBudgetMs: env.AGENT_CONTINUATION_BUDGET_MS,
      runDeadlineMs: env.AGENT_RUN_DEADLINE_MS,
      approvalTtlMs: env.AGENT_APPROVAL_TTL_HOURS * 3600_000,
      confirmationTtlMs: env.AGENT_CONFIRMATION_TTL_HOURS * 3600_000,
      historyBudgetTokens: env.AGENT_HISTORY_BUDGET_TOKENS,
      leaseMs: 5 * 60_000,
    },
    auth: {
      absoluteTtlMs: env.SESSION_ABSOLUTE_TTL_DAYS * DAY_MS,
      idleTtlMs: env.SESSION_IDLE_TTL_DAYS * DAY_MS,
      registrationEnabled: env.REGISTRATION_ENABLED,
      // __Host- prefix requires Secure + Path=/ + no Domain; only usable over HTTPS.
      cookieName: cookieSecure ? '__Host-sid' : 'sid',
      cookieSecure,
    },
    rateLimits: {
      login: { limit: 5, windowSec: 60 },
      loginPerIp: { limit: 30, windowSec: 60 },
      register: { limit: 5, windowSec: 60 },
      api: { limit: 300, windowSec: 60 },
      agentRun: { limit: 20, windowSec: 60 },
    },
  };
}

export function loadConfig(source: Record<string, string | undefined> = process.env): Config {
  return buildConfig(parseEnv(source));
}
