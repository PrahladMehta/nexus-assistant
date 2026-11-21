import { createHash } from 'node:crypto';
import { DateTime } from 'luxon';
import { ToolError } from '../agent/tools/types.js';
import type { IntegrationsService } from '../integrations/integrations.service.js';
import { GoogleApi } from '../google/google-api.js';
import { freeSlots, mergeIntervals, type Interval } from './availability.js';

const API = 'https://www.googleapis.com/calendar/v3';
const CAL = `${API}/calendars/primary`;
type Json = Record<string, unknown>;

export interface CalendarEvent {
  id: string;
  title: string;
  allDay: boolean;
  /** ISO date-time with offset, or YYYY-MM-DD for all-day events. */
  start: string;
  /** Inclusive end date for all-day events; ISO date-time otherwise. */
  end: string;
  /** Human-friendly start in the user's zone. */
  when: string;
  location: string | null;
  description: string | null;
  attendees: { email: string; responseStatus: string | null }[];
  link: string | null;
  status: string;
  organizer: string | null;
}

/** Times as the agent/API supplies them. */
export interface EventTimes {
  /** ISO date-time with offset, or YYYY-MM-DD for an all-day event. */
  start: string;
  /** Same form as start. All-day: inclusive last day. Optional if durationMinutes is given. */
  end?: string;
  durationMinutes?: number;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Google needs event ids of 5–1024 chars from base32hex (0-9, a-v); hex is a subset. */
export const clientEventId = (key: string) => createHash('sha256').update(key).digest('hex');

export class CalendarService {
  private readonly api: GoogleApi;

  constructor(integrations: IntegrationsService, fetchFn?: typeof fetch) {
    this.api = new GoogleApi(integrations, fetchFn);
  }

  private call(
    userId: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    opts: { body?: unknown; signal?: AbortSignal; pass?: number[] } = {},
  ) {
    return this.api.call(userId, { service: 'Calendar', method, url, ...opts });
  }

  /** Converts API/agent times into Google's start/end objects (all-day end is exclusive there). */
  toGoogleTimes(times: EventTimes, timezone: string): { start: Json; end: Json } {
    if (DATE_ONLY.test(times.start)) {
      const start = DateTime.fromISO(times.start, { zone: timezone });
      const lastDay = times.end ? DateTime.fromISO(times.end, { zone: timezone }) : start;
      if (!start.isValid || !lastDay.isValid || !(times.end ? DATE_ONLY.test(times.end) : true)) {
        throw new ToolError(
          'non_retryable',
          'INVALID_TIME',
          'All-day events need dates in YYYY-MM-DD for both start and end',
        );
      }
      if (lastDay < start)
        throw new ToolError('non_retryable', 'INVALID_TIME', 'End date is before start date');
      return {
        start: { date: start.toISODate() },
        end: { date: lastDay.plus({ days: 1 }).toISODate() },
      };
    }
    const start = DateTime.fromISO(times.start, { setZone: true });
    if (!start.isValid || !/[+-]\d{2}:?\d{2}$|Z$/.test(times.start)) {
      throw new ToolError(
        'non_retryable',
        'INVALID_TIME',
        'Timed events need ISO 8601 with an offset, e.g. 2026-02-14T18:00:00+05:30',
      );
    }
    const end = times.end
      ? DateTime.fromISO(times.end, { setZone: true })
      : start.plus({ minutes: times.durationMinutes ?? 60 });
    if (!end.isValid || end <= start)
      throw new ToolError('non_retryable', 'INVALID_TIME', 'End must be after start');
    if (end.diff(start, 'days').days > 14)
      throw new ToolError(
        'non_retryable',
        'INVALID_TIME',
        'Events longer than 14 days are not supported',
      );
    return {
      start: { dateTime: start.toISO(), timeZone: timezone },
      end: { dateTime: end.toISO(), timeZone: timezone },
    };
  }

  toEvent(e: Json, timezone: string): CalendarEvent {
    const start = (e.start ?? {}) as { date?: string; dateTime?: string };
    const end = (e.end ?? {}) as { date?: string; dateTime?: string };
    const allDay = Boolean(start.date);
    const inclusiveEnd =
      allDay && end.date
        ? DateTime.fromISO(end.date).minus({ days: 1 }).toISODate()!
        : (end.dateTime ?? '');
    const when = allDay
      ? start.date === inclusiveEnd
        ? `${DateTime.fromISO(start.date!).toFormat('ccc d LLL yyyy')} (all day)`
        : `${DateTime.fromISO(start.date!).toFormat('ccc d LLL')} – ${DateTime.fromISO(inclusiveEnd).toFormat('ccc d LLL yyyy')} (all day)`
      : `${DateTime.fromISO(start.dateTime!, { zone: timezone }).toFormat('ccc d LLL yyyy, HH:mm')}–${DateTime.fromISO(end.dateTime!, { zone: timezone }).toFormat('HH:mm')}`;
    const description = typeof e.description === 'string' ? e.description.slice(0, 1000) : null;
    return {
      id: String(e.id),
      title: typeof e.summary === 'string' ? e.summary : '(no title)',
      allDay,
      start: allDay ? start.date! : start.dateTime!,
      end: inclusiveEnd,
      when,
      location: typeof e.location === 'string' ? e.location : null,
      description,
      attendees: ((e.attendees ?? []) as { email?: string; responseStatus?: string }[])
        .filter((a) => a.email)
        .map((a) => ({ email: a.email!, responseStatus: a.responseStatus ?? null })),
      link: typeof e.htmlLink === 'string' ? e.htmlLink : null,
      status: typeof e.status === 'string' ? e.status : 'confirmed',
      organizer: ((e.organizer ?? {}) as { email?: string }).email ?? null,
    };
  }

  async listEvents(
    userId: string,
    timezone: string,
    q: { timeMin: Date; timeMax: Date; query?: string; maxResults: number },
    signal?: AbortSignal,
  ): Promise<CalendarEvent[]> {
    const qs = new URLSearchParams({
      timeMin: q.timeMin.toISOString(),
      timeMax: q.timeMax.toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: String(q.maxResults),
      timeZone: timezone,
      ...(q.query ? { q: q.query } : {}),
    });
    const { json } = await this.call(userId, 'GET', `${CAL}/events?${qs}`, { signal });
    return ((json.items ?? []) as Json[])
      .filter((e) => e.status !== 'cancelled')
      .map((e) => this.toEvent(e, timezone));
  }

  async getEvent(
    userId: string,
    timezone: string,
    eventId: string,
    signal?: AbortSignal,
  ): Promise<CalendarEvent> {
    const { json } = await this.call(
      userId,
      'GET',
      `${CAL}/events/${encodeURIComponent(eventId)}`,
      { signal },
    );
    return this.toEvent(json, timezone);
  }

  async availability(
    userId: string,
    timezone: string,
    q: {
      from: Date;
      to: Date;
      minMinutes: number;
      workStart: string;
      workEnd: string;
      includeWeekends: boolean;
    },
    signal?: AbortSignal,
  ) {
    if (q.to <= q.from)
      throw new ToolError('non_retryable', 'INVALID_TIME', '"to" must be after "from"');
    if (q.to.getTime() - q.from.getTime() > 31 * 24 * 3600_000) {
      throw new ToolError('non_retryable', 'INVALID_TIME', 'Check at most 31 days at a time');
    }
    const { json } = await this.call(userId, 'POST', `${API}/freeBusy`, {
      body: {
        timeMin: q.from.toISOString(),
        timeMax: q.to.toISOString(),
        timeZone: timezone,
        items: [{ id: 'primary' }],
      },
      signal,
    });
    const calendars = (json.calendars ?? {}) as Record<
      string,
      { busy?: { start: string; end: string }[] }
    >;
    const busy: Interval[] = mergeIntervals(
      (calendars.primary?.busy ?? []).map((b) => ({
        start: new Date(b.start),
        end: new Date(b.end),
      })),
    );
    const slots = freeSlots({ ...q, busy, timezone });
    const fmt = (d: Date) => DateTime.fromJSDate(d, { zone: timezone }).toISO()!;
    return {
      timezone,
      busy: busy.map((b) => ({ start: fmt(b.start), end: fmt(b.end) })),
      freeSlots: slots.map((s) => ({
        start: fmt(s.start),
        end: fmt(s.end),
        minutes: Math.round((s.end.getTime() - s.start.getTime()) / 60_000),
      })),
    };
  }

  /** Idempotent: the event id is derived from the step's idempotency key. */
  async createEvent(
    userId: string,
    timezone: string,
    input: EventTimes & {
      title: string;
      location?: string;
      description?: string;
      attendees?: string[];
      sendInvites: boolean;
    },
    opts: { idempotencyKey: string; signal?: AbortSignal },
  ): Promise<CalendarEvent & { alreadyExisted: boolean }> {
    const id = clientEventId(opts.idempotencyKey);
    const body = {
      id,
      summary: input.title,
      ...(input.location ? { location: input.location } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.attendees?.length
        ? { attendees: input.attendees.map((email) => ({ email })) }
        : {}),
      ...this.toGoogleTimes(input, timezone),
    };
    const sendUpdates = input.sendInvites && input.attendees?.length ? 'all' : 'none';
    const res = await this.call(userId, 'POST', `${CAL}/events?sendUpdates=${sendUpdates}`, {
      body,
      signal: opts.signal,
      pass: [409],
    });
    if (res.status === 409) {
      // Created by an earlier attempt whose response was lost.
      return { ...(await this.getEvent(userId, timezone, id, opts.signal)), alreadyExisted: true };
    }
    return { ...this.toEvent(res.json, timezone), alreadyExisted: false };
  }

  async updateEvent(
    userId: string,
    timezone: string,
    input: Partial<EventTimes> & {
      eventId: string;
      title?: string;
      location?: string | null;
      description?: string | null;
      attendees?: string[];
      sendInvites: boolean;
    },
    signal?: AbortSignal,
  ): Promise<CalendarEvent> {
    const body: Json = {};
    if (input.title !== undefined) body.summary = input.title;
    if (input.location !== undefined) body.location = input.location ?? '';
    if (input.description !== undefined) body.description = input.description ?? '';
    if (input.attendees !== undefined) body.attendees = input.attendees.map((email) => ({ email }));
    if (input.start)
      Object.assign(
        body,
        this.toGoogleTimes(
          { start: input.start, end: input.end, durationMinutes: input.durationMinutes },
          timezone,
        ),
      );
    if (Object.keys(body).length === 0)
      throw new ToolError('non_retryable', 'NOTHING_TO_UPDATE', 'Nothing to change');
    const { json } = await this.call(
      userId,
      'PATCH',
      `${CAL}/events/${encodeURIComponent(input.eventId)}?sendUpdates=${input.sendInvites ? 'all' : 'none'}`,
      { body, signal },
    );
    return this.toEvent(json, timezone);
  }

  /** Idempotent: deleting an already-deleted event succeeds. */
  async deleteEvent(
    userId: string,
    eventId: string,
    notify: boolean,
    signal?: AbortSignal,
  ): Promise<{ deleted: true; alreadyDeleted: boolean }> {
    const res = await this.call(
      userId,
      'DELETE',
      `${CAL}/events/${encodeURIComponent(eventId)}?sendUpdates=${notify ? 'all' : 'none'}`,
      {
        signal,
        pass: [410],
      },
    );
    return { deleted: true, alreadyDeleted: res.status === 410 };
  }
}
