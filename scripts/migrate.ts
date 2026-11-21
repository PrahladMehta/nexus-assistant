import { runMigrations } from '../src/db/migrate.js';

const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL_UNPOOLED or DATABASE_URL must be set');
  process.exit(1);
}

const safeTarget = url.replace(/\/\/[^@]*@/, '//***@');
console.log(`Applying migrations to ${safeTarget}`);
await runMigrations(url);
console.log('Migrations applied');
