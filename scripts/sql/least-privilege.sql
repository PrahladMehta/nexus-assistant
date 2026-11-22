-- Least-privilege runtime role for the Jarvis API.
--
-- Run once per database as the owner (e.g. Neon's default role), after migrations:
--   psql "$DATABASE_URL_UNPOOLED" -v app_password="'<strong password>'" -f scripts/sql/least-privilege.sql
-- Then point DATABASE_URL at jarvis_app. Migrations keep using the owner role.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jarvis_app') THEN
    CREATE ROLE jarvis_app LOGIN;
  END IF;
END $$;

ALTER ROLE jarvis_app WITH PASSWORD :app_password;

GRANT USAGE ON SCHEMA public TO jarvis_app;

-- Normal data access on application tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO jarvis_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO jarvis_app;

-- The audit trail is append-only for the application.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM jarvis_app;

-- No DDL: the app can't alter or drop tables, or read the migration journal's internals.
REVOKE CREATE ON SCHEMA public FROM jarvis_app;

-- Tables created by future migrations get the same defaults (audit_logs is handled above).
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO jarvis_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO jarvis_app;
