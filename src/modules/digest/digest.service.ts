import { and, eq, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { z } from 'zod';
import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { Logger } from '../../core/logging/logger.js';
import { localDate } from '../../core/time/periods.js';
import { messages } from '../conversations/conversations.schema.js';
import type { ConversationsService } from '../conversations/conversations.service.js';
import type { ExpensesService } from '../expenses/expenses.service.js';
import type { RemindersService } from '../reminders/reminders.service.js';
import type { SettingsService } from '../settings/settings.service.js';
import type { UserSettings } from '../settings/settings.types.js';
import type { IntegrationsService } from '../integrations/integrations.service.js';
import type { CalendarService } from '../calendar/calendar.service.js';
import type { GmailService } from '../gmail/gmail.service.js';
import type { JobTypeHandler } from '../jobs/jobs.types.js';
import type { ScheduledJobsService } from '../jobs/scheduled-jobs.service.js';
import type { OutboxService } from '../jobs/outbox.service.js';

export const DIGEST_JOB = 'digest.daily';

export interface DigestSection {
  title: string;
  lines: string[];
  /** Why the section is empty/unavailable, if so. */
  note?: string;
}

export interface Digest {
  date: string;
  timezone: string;
  sections: DigestSection[];
  text: string;
}

/** Next local occurrence of HH:MM strictly after `now` (DST-safe via local arithmetic). */
export function nextDigestTime(now: Date, timezone: string, hhmm: string): Date {
  const [hour, minute] = hhmm.split(':').map(Number) as [number, number];
  const local = DateTime.fromJSDate(now, { zone: timezone });
  let candidate = local.set({ hour, minute, second: 0, millisecond: 0 });
  if (candidate <= local) candidate = candidate.plus({ days: 1 }).set({ hour, minute });
  return candidate.toJSDate();
}

/**
 * The daily digest: today's calendar, reminders, recent unread email and spending.
 * Built deterministically (no LLM), so it is cheap and can't be steered by email content.
 * Each section degrades gracefully when an integration is missing or failing.
 */
export class DigestService {
  constructor(
    private readonly d: {
      db: Database;
      clock: Clock;
      logger: Logger;
      settings: SettingsService;
      conversations: ConversationsService;
      expenses: ExpensesService;
      reminders: RemindersService;
      integrations: IntegrationsService;
      calendar: CalendarService;
      gmail: GmailService;
      jobs: ScheduledJobsService;
      outbox: OutboxService;
    },
  ) {}

  async build(userId: string): Promise<Digest> {
    const settings = await this.d.settings.get(userId);
    const tz = settings.timezone;
    const now = this.d.clock.now();
    const date = localDate(now, tz);
    const connected = await this.d.integrations.connected(userId);
    const sections: DigestSection[] = [];
    const safe = async (
      title: string,
      fn: () => Promise<DigestSection>,
    ): Promise<DigestSection> => {
      try {
        return await fn();
      } catch (err) {
        this.d.logger.warn({ err, userId, section: title }, 'digest section failed');
        return { title, lines: [], note: 'Unavailable right now.' };
      }
    };

    sections.push(
      await safe('Calendar', async () => {
        if (!connected.has('google'))
          return { title: 'Calendar', lines: [], note: 'Connect Google to see your events.' };
        const day = DateTime.fromISO(date, { zone: tz });
        const events = await this.d.calendar.listEvents(userId, tz, {
          timeMin: day.startOf('day').toJSDate(),
          timeMax: day.endOf('day').toJSDate(),
          maxResults: 20,
        });
        return {
          title: 'Calendar',
          lines: events.map((e) =>
            e.allDay
              ? `All day — ${e.title}`
              : `${DateTime.fromISO(e.start, { zone: tz }).toFormat('HH:mm')} — ${e.title}${e.location ? ` (${e.location})` : ''}`,
          ),
          note: events.length ? undefined : 'Nothing scheduled.',
        };
      }),
    );

    sections.push(
      await safe('Reminders', async () => {
        const page = await this.d.reminders.list(userId, {
          status: 'scheduled',
          period: 'today',
          limit: 20,
        });
        return {
          title: 'Reminders',
          lines: page.items.map(
            (r) => `${DateTime.fromISO(r.dueAt, { zone: tz }).toFormat('HH:mm')} — ${r.title}`,
          ),
          note: page.items.length ? undefined : 'No reminders today.',
        };
      }),
    );

    sections.push(
      await safe('Email', async () => {
        if (!connected.has('google'))
          return { title: 'Email', lines: [], note: 'Connect Google to see unread email.' };
        const unread = await this.d.gmail.search(userId, 'is:unread newer_than:1d', 10);
        return {
          title: 'Email',
          lines: unread.map(
            (m) =>
              `${(m.from ?? 'Unknown').replace(/\s*<[^>]+>/, '')} — ${m.subject ?? '(no subject)'}`,
          ),
          note: unread.length ? undefined : 'No new unread email.',
        };
      }),
    );

    sections.push(
      await safe('Spending this month', async () => {
        const summary = await this.d.expenses.summary(userId, { period: 'this_month' });
        return {
          title: 'Spending this month',
          lines: summary.currencies.map((c) => {
            const top = c.byCategory[0];
            return `${c.currency} ${c.total} across ${c.count} expense${c.count === 1 ? '' : 's'}${top ? ` (most on ${top.name}: ${top.total})` : ''}`;
          }),
          note: summary.currencies.length ? undefined : 'No expenses recorded yet.',
        };
      }),
    );

    const heading = `Good morning! Here's your day — ${DateTime.fromISO(date, { zone: tz }).toFormat('cccc d LLLL')}`;
    const text = [
      heading,
      ...sections.map((s) =>
        [
          `\n## ${s.title}`,
          ...(s.lines.length ? s.lines.map((l) => `- ${l}`) : [s.note ?? '']),
        ].join('\n'),
      ),
    ].join('\n');
    return { date, timezone: tz, sections, text };
  }

  /** Delivers today's digest once per channel (in-app checks for an existing digest; email uses Message-ID). */
  async deliver(
    userId: string,
    attempt = 1,
  ): Promise<{ date: string; inApp: boolean; email: boolean }> {
    const settings = await this.d.settings.get(userId);
    const digest = await this.build(userId);
    const conversation = await this.d.conversations.getOrCreateSystemConversation(
      userId,
      'digest',
      'Daily digest',
    );
    const [existing] = await this.d.db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversation.id),
          sql`${messages.contentJson}->>'digestDate' = ${digest.date}`,
        ),
      )
      .limit(1);
    let inApp = false;
    if (!existing && settings.digestChannels.includes('in_app')) {
      await this.d.conversations.appendMessage(userId, conversation.id, {
        role: 'assistant',
        content: digest.text,
        contentJson: { digestDate: digest.date },
      });
      inApp = true;
    }
    let email = false;
    if (
      settings.digestChannels.includes('email') &&
      (await this.d.integrations.connected(userId)).has('google')
    ) {
      const to = (await this.d.integrations.metadata(userId, 'google')).email;
      if (typeof to === 'string') {
        const sent = await this.d.gmail.send(
          userId,
          { to: [to], subject: `Your day — ${digest.date}`, body: `${digest.text}\n\n— Jarvis` },
          { idempotencyKey: `digest:${userId}:${digest.date}`, attempt },
        );
        email = !sent.alreadyExisted;
      }
    }
    return { date: digest.date, inApp, email };
  }

  /** Called whenever settings change: (re)schedule or cancel the user's daily digest job. */
  async syncSchedule(userId: string, settings: UserSettings): Promise<void> {
    const events = await this.d.db.transaction(async (tx) => {
      if (!settings.digestEnabled) {
        await this.d.jobs.cancel(tx, `digest:${userId}`);
        return [];
      }
      const runAt = nextDigestTime(this.d.clock.now(), settings.timezone, settings.digestLocalTime);
      return (
        await this.d.jobs.schedule(tx, {
          userId,
          jobType: DIGEST_JOB,
          payload: { userId },
          runAt,
          dedupeKey: `digest:${userId}`,
        })
      ).events;
    });
    await this.d.outbox.flush(events);
  }

  jobType(): JobTypeHandler<typeof JobPayload> {
    return {
      jobType: DIGEST_JOB,
      payload: JobPayload,
      run: async ({ userId }, { now, job }) => {
        const settings = await this.d.settings.get(userId);
        if (!settings.digestEnabled) return { output: { skipped: 'disabled' } };
        const result = await this.deliver(userId, job.attempts);
        return {
          output: result,
          nextRunAt: nextDigestTime(now, settings.timezone, settings.digestLocalTime),
        };
      },
    };
  }
}

const JobPayload = z.object({ userId: z.uuid() });
