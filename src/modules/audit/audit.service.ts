import type { DbExecutor } from '../../db/client.js';
import type { RequestContext } from '../../core/http/request-context.js';
import { redact } from '../../core/security/redact.js';
import { auditLogs } from './audit.schema.js';

export interface AuditEvent {
  userId: string | null;
  actorType: 'user' | 'agent' | 'system';
  actorId?: string | null;
  action: string;
  resourceType?: string;
  resourceId?: string;
  runId?: string;
  approvalId?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Append-only audit trail. Pass the transaction executor when the audited change
 * is transactional so the audit row commits (or rolls back) with it.
 */
export class AuditService {
  constructor(private readonly db: DbExecutor) {}

  async record(
    event: AuditEvent,
    ctx: RequestContext,
    executor: DbExecutor = this.db,
  ): Promise<void> {
    await executor.insert(auditLogs).values({
      userId: event.userId,
      actorType: event.actorType,
      actorId: event.actorId ?? event.userId,
      action: event.action,
      resourceType: event.resourceType ?? null,
      resourceId: event.resourceId ?? null,
      runId: event.runId ?? null,
      approvalId: event.approvalId ?? null,
      requestId: ctx.requestId || null,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      metadata: redact(event.metadata ?? {}),
    });
  }
}
