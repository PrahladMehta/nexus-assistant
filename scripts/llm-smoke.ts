/**
 * Dev-only: sends one structured prompt to the configured provider.
 *   npm run llm:smoke
 */
import { z } from 'zod';
import { loadConfig } from '../src/config/env.js';
import { createLlmClient } from '../src/modules/agent/llm/factory.js';

const config = loadConfig();
const client = createLlmClient(config.llm);
const Answer = z.object({
  intent: z.string().describe('snake_case intent label'),
  amount: z.number().nullable(),
  currency: z.string().nullable(),
});

console.log(`Provider: ${config.llm.provider}, model: ${client.modelFor('fast')}`);
const started = Date.now();
const result = await client.generateStructured(Answer, {
  modelRole: 'fast',
  messages: [
    { role: 'system', content: 'Classify the user command. Reply with JSON only.' },
    { role: 'user', content: 'I spent 450 rupees on lunch today' },
  ],
  temperature: 0,
});
console.log(JSON.stringify({ ...result, latencyMs: Date.now() - started }, null, 2));
