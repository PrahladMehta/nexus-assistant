import { createHash } from 'node:crypto';
import { parseHTML } from 'linkedom';
import type { Logger } from '../../core/logging/logger.js';
import { ToolError } from '../agent/tools/types.js';
import type { IntegrationsService } from '../integrations/integrations.service.js';
import {
  MimeError,
  buildMime,
  extractText,
  header,
  toBase64Url,
  type GmailPart,
  type OutgoingEmail,
} from './mime.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TIMEOUT_MS = 15_000;
const MESSAGE_ID_DOMAIN = 'jarvis.mail';

type Json = Record<string, unknown>;

export interface EmailSummary {
  id: string;
  threadId: string;
  from: string | null;
  to: string | null;
  subject: string | null;
  date: string | null;
  snippet: string;
  unread: boolean;
}

export interface ThreadMessage extends EmailSummary {
  body: string;
  messageIdHeader: string | null;
}

export interface SentRef {
  id: string;
  threadId: string;
  /** true when an earlier attempt had already sent/drafted it (no duplicate created). */
  alreadyExisted: boolean;
}

const htmlToText = (html: string) =>
  (parseHTML(`<html><body>${html}</body></html>`).document.body?.textContent ?? '')
    .replace(/\s+\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();

/** Our Message-ID for an idempotency key; Gmail keeps it, so we can look the message up. */
export const jarvisMessageId = (key: string) =>
  `jarvis-${createHash('sha256').update(key).digest('hex').slice(0, 40)}@${MESSAGE_ID_DOMAIN}`;

/**
 * Gmail API access on behalf of a user. Tokens come from the vault; errors become
 * ToolErrors. Sends and drafts are idempotent: each carries a deterministic Message-ID
 * that is looked up before creating anything.
 */
export class GmailService {
  constructor(
    private readonly integrations: IntegrationsService,
    private readonly logger: Logger,
    private readonly opts: { fetchFn?: typeof fetch; lookupDelaysMs?: number[] } = {},
  ) {}

  private async call(
    userId: string,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Json> {
    const token = await this.integrations.accessToken(userId, 'google');
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let res: Response;
    try {
      res = await (this.opts.fetchFn ?? fetch)(`${API}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      // Safe to retry even for writes: sends/drafts are reconciled by Message-ID first.
      throw new ToolError(
        'retryable',
        timeout.aborted ? 'GMAIL_TIMEOUT' : 'GMAIL_UNREACHABLE',
        `Gmail did not respond: ${(err as Error).message}`,
      );
    }
    const json = (await res.json().catch(() => ({}))) as Json;
    if (res.ok) return json;
    const message =
      ((json.error as Json | undefined)?.message as string | undefined)?.slice(0, 300) ??
      `HTTP ${res.status}`;
    if (res.status === 401) {
      await this.integrations.markAuthFailed(userId, 'google', 'Google rejected the access token');
      throw new ToolError(
        'non_retryable',
        'INTEGRATION_NOT_CONNECTED',
        'Google access was revoked — please reconnect Google.',
      );
    }
    if (res.status === 403 && /insufficient|scope|permission/i.test(message)) {
      throw new ToolError(
        'non_retryable',
        'GOOGLE_PERMISSION',
        'Jarvis lacks Gmail permission — reconnect Google and allow Gmail access.',
      );
    }
    if (res.status === 404)
      throw new ToolError('non_retryable', 'GMAIL_NOT_FOUND', `Gmail: ${message}`);
    if (res.status === 429 || res.status >= 500)
      throw new ToolError('retryable', 'GMAIL_UNAVAILABLE', `Gmail is busy (${res.status})`);
    throw new ToolError(
      'non_retryable',
      'GMAIL_INVALID_REQUEST',
      `Gmail rejected the request: ${message}`,
    );
  }

  private toSummary(m: Json): EmailSummary {
    const payload = m.payload as GmailPart | undefined;
    const labels = (m.labelIds ?? []) as string[];
    return {
      id: String(m.id),
      threadId: String(m.threadId),
      from: header(payload, 'From'),
      to: header(payload, 'To'),
      subject: header(payload, 'Subject'),
      date: header(payload, 'Date'),
      snippet: String(m.snippet ?? ''),
      unread: labels.includes('UNREAD'),
    };
  }

  /** Gmail search syntax, e.g. `from:boss is:unread newer_than:7d`. */
  async search(
    userId: string,
    query: string,
    maxResults: number,
    signal?: AbortSignal,
  ): Promise<EmailSummary[]> {
    const qs = new URLSearchParams({ q: query, maxResults: String(maxResults) });
    const list = await this.call(userId, 'GET', `/messages?${qs}`, undefined, signal);
    const ids = ((list.messages ?? []) as { id: string }[]).map((m) => m.id);
    const meta = new URLSearchParams({ format: 'metadata' });
    for (const h of ['From', 'To', 'Subject', 'Date']) meta.append('metadataHeaders', h);
    const out: EmailSummary[] = [];
    // Small batches: polite to the API, still fast.
    for (let i = 0; i < ids.length; i += 5) {
      const batch = await Promise.all(
        ids
          .slice(i, i + 5)
          .map((id) => this.call(userId, 'GET', `/messages/${id}?${meta}`, undefined, signal)),
      );
      out.push(...batch.map((m) => this.toSummary(m)));
    }
    return out;
  }

  async readThread(
    userId: string,
    threadId: string,
    maxCharsPerMessage: number,
    signal?: AbortSignal,
  ) {
    if (!/^[A-Za-z0-9]{6,64}$/.test(threadId))
      throw new ToolError(
        'non_retryable',
        'INVALID_THREAD_ID',
        `"${threadId}" is not a Gmail thread id`,
      );
    const thread = await this.call(
      userId,
      'GET',
      `/threads/${threadId}?format=full`,
      undefined,
      signal,
    );
    const messages: ThreadMessage[] = ((thread.messages ?? []) as Json[]).map((m) => {
      const text = extractText(m.payload as GmailPart, htmlToText).trim();
      return {
        ...this.toSummary(m),
        body:
          text.length > maxCharsPerMessage
            ? `${text.slice(0, maxCharsPerMessage)}…[truncated]`
            : text,
        messageIdHeader: header(m.payload as GmailPart, 'Message-ID'),
      };
    });
    return { threadId, subject: messages[0]?.subject ?? null, messages };
  }

  /** Looks for a message we already created with this Message-ID (sent mail or drafts). */
  private async findByMessageId(
    userId: string,
    messageId: string,
    where: 'in:sent' | 'in:drafts',
    signal?: AbortSignal,
  ) {
    const qs = new URLSearchParams({ q: `${where} rfc822msgid:${messageId}`, maxResults: '1' });
    const list = await this.call(userId, 'GET', `/messages?${qs}`, undefined, signal);
    const found = ((list.messages ?? []) as { id: string; threadId: string }[])[0];
    return found ?? null;
  }

  private async replyHeaders(userId: string, threadId: string | undefined, signal?: AbortSignal) {
    if (!threadId) return {};
    const thread = await this.readThread(userId, threadId, 1, signal);
    const ids = thread.messages
      .map((m) => m.messageIdHeader)
      .filter((x): x is string => Boolean(x));
    const last = ids.at(-1);
    return last ? { inReplyTo: last, references: ids.slice(-10) } : {};
  }

  private mime(email: Omit<OutgoingEmail, 'messageId'> & { idempotencyKey: string }): {
    raw: string;
    messageId: string;
  } {
    const messageId = jarvisMessageId(email.idempotencyKey);
    try {
      return { raw: toBase64Url(buildMime({ ...email, messageId })), messageId };
    } catch (err) {
      if (err instanceof MimeError)
        throw new ToolError('non_retryable', 'INVALID_EMAIL', err.message);
      throw err;
    }
  }

  /** Lookup is retried briefly on later attempts: Gmail's search index can lag by seconds. */
  private async alreadyCreated(
    userId: string,
    messageId: string,
    where: 'in:sent' | 'in:drafts',
    attempt: number,
    signal?: AbortSignal,
  ) {
    const delays = attempt > 1 ? (this.opts.lookupDelaysMs ?? [0, 1_000, 2_000]) : [0];
    for (const delay of delays) {
      if (delay) await new Promise((r) => setTimeout(r, delay));
      const found = await this.findByMessageId(userId, messageId, where, signal);
      if (found) return found;
    }
    return null;
  }

  async createDraft(
    userId: string,
    email: {
      to: string[];
      cc?: string[];
      bcc?: string[];
      subject: string;
      body: string;
      replyToThreadId?: string;
    },
    opts: { idempotencyKey: string; attempt: number; signal?: AbortSignal },
  ): Promise<SentRef & { draftId: string | null }> {
    const { raw, messageId } = this.mime({
      ...email,
      ...(await this.replyHeaders(userId, email.replyToThreadId, opts.signal)),
      idempotencyKey: opts.idempotencyKey,
    });
    const existing = await this.alreadyCreated(
      userId,
      messageId,
      'in:drafts',
      opts.attempt,
      opts.signal,
    );
    if (existing)
      return { id: existing.id, threadId: existing.threadId, draftId: null, alreadyExisted: true };
    const draft = await this.call(
      userId,
      'POST',
      '/drafts',
      { message: { raw, ...(email.replyToThreadId ? { threadId: email.replyToThreadId } : {}) } },
      opts.signal,
    );
    const message = (draft.message ?? {}) as Json;
    return {
      id: String(message.id),
      threadId: String(message.threadId),
      draftId: String(draft.id),
      alreadyExisted: false,
    };
  }

  async send(
    userId: string,
    email: {
      to: string[];
      cc?: string[];
      bcc?: string[];
      subject: string;
      body: string;
      replyToThreadId?: string;
    },
    opts: { idempotencyKey: string; attempt: number; signal?: AbortSignal },
  ): Promise<SentRef> {
    const { raw, messageId } = this.mime({
      ...email,
      ...(await this.replyHeaders(userId, email.replyToThreadId, opts.signal)),
      idempotencyKey: opts.idempotencyKey,
    });
    // Never send twice: if an earlier attempt got through, return that message.
    const existing = await this.alreadyCreated(
      userId,
      messageId,
      'in:sent',
      opts.attempt,
      opts.signal,
    );
    if (existing) {
      this.logger.info({ messageId }, 'email already sent by an earlier attempt; not resending');
      return { id: existing.id, threadId: existing.threadId, alreadyExisted: true };
    }
    const sent = await this.call(
      userId,
      'POST',
      '/messages/send',
      { raw, ...(email.replyToThreadId ? { threadId: email.replyToThreadId } : {}) },
      opts.signal,
    );
    return { id: String(sent.id), threadId: String(sent.threadId), alreadyExisted: false };
  }
}
