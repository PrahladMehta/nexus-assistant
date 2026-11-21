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

  // Present only on Vercel
  VERCEL: z.string().optional(),
  VERCEL_ENV: z.enum(['production', 'preview', 'development']).optional(),
});

export type Env = z.infer<typeof EnvSchema>;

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
    },
  };
}

export function loadConfig(source: Record<string, string | undefined> = process.env): Config {
  return buildConfig(parseEnv(source));
}
