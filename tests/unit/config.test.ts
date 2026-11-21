import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';

const base = {
  NODE_ENV: 'development',
  APP_ENV: 'local',
  PUBLIC_BASE_URL: 'http://localhost:3000',
  DATABASE_URL: 'postgres://u:p@localhost:5434/jarvis',
  ENCRYPTION_KEYS: 'v1:dGVzdC1vbmx5LWtleS1ub3QtZm9yLXByb2R1Y3Rpb24=',
};

describe('config', () => {
  it('applies defaults for a local environment', () => {
    const config = loadConfig(base);
    expect(config.port).toBe(3000);
    expect(config.auth.cookieName).toBe('sid');
    expect(config.auth.cookieSecure).toBe(false);
    expect(config.trustProxy).toBe(false);
    expect(config.auth.absoluteTtlMs).toBe(30 * 24 * 3600 * 1000);
  });

  it('fails fast with a readable message on invalid values', () => {
    let message = '';
    try {
      loadConfig({ ...base, PUBLIC_BASE_URL: 'not a url', PORT: '-1' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^Invalid environment configuration/);
    expect(message).toContain('PUBLIC_BASE_URL');
    expect(message).toContain('PORT');
  });

  it('requires DATABASE_URL', () => {
    const { DATABASE_URL: _omit, ...rest } = base;
    expect(() => loadConfig(rest)).toThrow(/DATABASE_URL/);
  });

  it('uses secure __Host- cookies and proxy trust in deployed environments', () => {
    const config = loadConfig({
      ...base,
      NODE_ENV: 'production',
      APP_ENV: 'production',
      PUBLIC_BASE_URL: 'https://jarvis.example.com',
      DATABASE_URL: 'postgres://u:p@ep-x.neon.tech/db',
      VERCEL: '1',
      VERCEL_ENV: 'production',
      JOB_DISPATCHER: 'qstash',
      QSTASH_TOKEN: 't',
      QSTASH_CURRENT_SIGNING_KEY: 'c',
      QSTASH_NEXT_SIGNING_KEY: 'n',
    });
    expect(config.auth.cookieName).toBe('__Host-sid');
    expect(config.auth.cookieSecure).toBe(true);
    expect(config.trustProxy).toBe(1);
  });

  describe('environment isolation guard', () => {
    const prod = {
      ...base,
      NODE_ENV: 'production',
      APP_ENV: 'production',
      PUBLIC_BASE_URL: 'https://jarvis.example.com',
      DATABASE_URL: 'postgres://u:p@ep-x.neon.tech/db',
    };

    it('rejects APP_ENV that does not match VERCEL_ENV (preview using production config)', () => {
      expect(() => loadConfig({ ...prod, VERCEL: '1', VERCEL_ENV: 'preview' })).toThrow(
        /does not match VERCEL_ENV/,
      );
    });

    it('rejects a deployed environment pointed at a localhost database', () => {
      expect(() => loadConfig({ ...prod, DATABASE_URL: 'postgres://u:p@localhost/db' })).toThrow(
        /localhost/,
      );
    });

    it('rejects plain-http PUBLIC_BASE_URL in production', () => {
      expect(() => loadConfig({ ...prod, PUBLIC_BASE_URL: 'http://jarvis.example.com' })).toThrow(
        /https/,
      );
    });

    it('rejects production APP_ENV without NODE_ENV=production', () => {
      expect(() => loadConfig({ ...prod, NODE_ENV: 'development' })).toThrow(/NODE_ENV=production/);
    });
  });
});
