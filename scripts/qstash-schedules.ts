/**
 * Idempotently creates/updates the QStash schedules that drive periodic work.
 *   npm run qstash:schedules
 */
import { Client } from '@upstash/qstash';
import { loadConfig } from '../src/config/env.js';

const config = loadConfig();
if (config.jobs.dispatcher !== 'qstash') {
  console.error('JOB_DISPATCHER must be qstash (with QSTASH_TOKEN) to create schedules');
  process.exit(1);
}
const client = new Client({ token: config.jobs.qstash.token, baseUrl: config.jobs.qstash.url });

const schedules = [
  { scheduleId: 'jarvis-jobs-reconcile', cron: '*/5 * * * *', body: { kind: 'reconcile' } },
];

for (const s of schedules) {
  await client.schedules.create({
    scheduleId: s.scheduleId,
    destination: config.jobs.webhookUrl,
    cron: s.cron,
    body: JSON.stringify(s.body),
    headers: { 'content-type': 'application/json' },
    retries: 2,
  });
  console.log(`✓ ${s.scheduleId} (${s.cron}) → ${config.jobs.webhookUrl}`);
}
