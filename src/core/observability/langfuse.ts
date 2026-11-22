import { createHash, randomUUID } from 'node:crypto';
import type { Logger } from '../logging/logger.js';
import type { LlmCallRecord } from '../../modules/agent/llm/types.js';
import { currentObs } from './context.js';

export interface LangfuseOptions {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  fetchFn?: typeof fetch;
  /** Events buffered before a flush is triggered. */
  batchSize?: number;
}

interface IngestionEvent {
  id: string;
  type: 'trace-create' | 'generation-create';
  timestamp: string;
  body: Record<string, unknown>;
}

/** Pseudonymous user id for third-party telemetry (never the raw id or email). */
const pseudonym = (userId: string) =>
  createHash('sha256').update(`jarvis:${userId}`).digest('hex').slice(0, 24);

/**
 * Sends LLM call metadata to Langfuse via its public ingestion API. Privacy by design:
 * only model, token usage, latency, status and correlation ids are exported — never
 * prompts, completions, tool arguments or personal data.
 */
export class LangfuseExporter {
  private buffer: IngestionEvent[] = [];
  private readonly tracesSent = new Set<string>();

  constructor(
    private readonly opts: LangfuseOptions,
    private readonly logger: Logger,
  ) {}

  llmCall(record: LlmCallRecord): void {
    const obs = currentObs();
    const traceId = obs.runId ?? obs.requestId ?? randomUUID();
    const now = new Date();
    if (!this.tracesSent.has(traceId)) {
      this.tracesSent.add(traceId);
      this.buffer.push({
        id: randomUUID(),
        type: 'trace-create',
        timestamp: now.toISOString(),
        body: {
          id: traceId,
          name: obs.runId ? 'agent.run' : 'request',
          ...(obs.userId ? { userId: pseudonym(obs.userId) } : {}),
          metadata: { requestId: obs.requestId ?? null },
        },
      });
    }
    this.buffer.push({
      id: randomUUID(),
      type: 'generation-create',
      timestamp: now.toISOString(),
      body: {
        id: randomUUID(),
        traceId,
        name: `llm.${record.modelRole}`,
        model: record.model,
        startTime: new Date(now.getTime() - record.latencyMs).toISOString(),
        endTime: now.toISOString(),
        usage: record.usage
          ? { input: record.usage.inputTokens, output: record.usage.outputTokens, unit: 'TOKENS' }
          : undefined,
        level: record.error ? 'ERROR' : 'DEFAULT',
        statusMessage: record.error ? `${record.error.kind}` : undefined,
        metadata: {
          provider: record.provider,
          structured: record.structured,
          attempt: record.attempt,
          finishReason: record.finishReason,
        },
      },
    });
    if (this.buffer.length >= (this.opts.batchSize ?? 20)) void this.flush();
  }

  /** Best effort; never throws. */
  async flush(): Promise<void> {
    if (!this.buffer.length) return;
    const batch = this.buffer.splice(0);
    try {
      const res = await (this.opts.fetchFn ?? fetch)(
        `${this.opts.baseUrl.replace(/\/$/, '')}/api/public/ingestion`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Basic ${Buffer.from(`${this.opts.publicKey}:${this.opts.secretKey}`).toString('base64')}`,
          },
          body: JSON.stringify({ batch }),
          signal: AbortSignal.timeout(3_000),
        },
      );
      if (!res.ok && res.status !== 207)
        this.logger.warn({ status: res.status }, 'langfuse ingestion rejected');
    } catch (err) {
      this.logger.warn({ err }, 'langfuse ingestion failed');
    }
    if (this.tracesSent.size > 10_000) this.tracesSent.clear();
  }
}
