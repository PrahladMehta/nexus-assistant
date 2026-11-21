import { DateTime } from 'luxon';
import { z } from 'zod';
import { PERIODS, periodRange } from '../../core/time/periods.js';
import type { AnyTool, ToolContext, ToolDefinition } from '../agent/tools/types.js';

const Time = z
  .string()
  .trim()
  .min(10)
  .max(40)
  .describe('ISO 8601 with offset (2026-02-14T18:00:00+05:30), or YYYY-MM-DD for an all-day event');
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Attendees = z.array(z.email()).max(50);

const Event = z.object({
  id: z.string(),
  title: z.string(),
  allDay: z.boolean(),
  start: z.string(),
  end: z.string(),
  when: z.string(),
  location: z.string().nullable(),
  description: z.string().nullable(),
  attendees: z.array(z.object({ email: z.string(), responseStatus: z.string().nullable() })),
  link: z.string().nullable(),
  status: z.string(),
  organizer: z.string().nullable(),
});

const tz = (ctx: ToolContext) => ctx.settings.timezone;
const localRange = (period: (typeof PERIODS)[number], ctx: ToolContext) => {
  const r = periodRange(period, ctx.clock.now(), tz(ctx));
  return {
    timeMin: DateTime.fromISO(r.from, { zone: tz(ctx) })
      .startOf('day')
      .toJSDate(),
    timeMax: DateTime.fromISO(r.to, { zone: tz(ctx) })
      .endOf('day')
      .toJSDate(),
  };
};

// ── read ────────────────────────────────────────────────────────────
const ListInput = z.object({
  period: z
    .enum(PERIODS)
    .optional()
    .describe('Calendar period in the user time zone (default: today)'),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  query: z.string().trim().max(100).optional().describe('Text to match in events'),
  maxResults: z.number().int().min(1).max(50).default(25),
});
const ListOut = z.object({ events: z.array(Event) });

export const listEventsTool: ToolDefinition<typeof ListInput, typeof ListOut> = {
  name: 'calendar.listEvents',
  description:
    "List events on the user's primary Google Calendar for a period or time range (expands recurring events).",
  input: ListInput,
  output: ListOut,
  risk: 'read',
  permission: 'calendar:read',
  approval: 'auto',
  requiresIntegration: 'google',
  sideEffect: 'none',
  // Invitations can contain text written by others.
  ingestsUntrustedContent: true,
  idempotent: true,
  handler: async (args, ctx) => {
    const range =
      args.from && args.to
        ? { timeMin: new Date(args.from), timeMax: new Date(args.to) }
        : localRange(args.period ?? 'today', ctx);
    return {
      events: await ctx.services.calendar.listEvents(
        ctx.userId,
        tz(ctx),
        { ...range, query: args.query, maxResults: args.maxResults },
        ctx.signal,
      ),
    };
  },
};

const AvailabilityInput = z.object({
  from: z.iso.datetime({ offset: true }).describe('Start of the window to check'),
  to: z.iso.datetime({ offset: true }).describe('End of the window (max 31 days later)'),
  durationMinutes: z
    .number()
    .int()
    .min(5)
    .max(600)
    .default(30)
    .describe('Minimum free slot length'),
  workingHoursStart: HHMM.default('09:00'),
  workingHoursEnd: HHMM.default('18:00'),
  includeWeekends: z.boolean().default(false),
});
const AvailabilityOut = z.object({
  timezone: z.string(),
  busy: z.array(z.object({ start: z.string(), end: z.string() })),
  freeSlots: z.array(z.object({ start: z.string(), end: z.string(), minutes: z.number() })),
});

export const checkAvailabilityTool: ToolDefinition<
  typeof AvailabilityInput,
  typeof AvailabilityOut
> = {
  name: 'calendar.checkAvailability',
  description:
    'Find when the user is free: busy times plus free slots (within working hours) of at least durationMinutes.',
  input: AvailabilityInput,
  output: AvailabilityOut,
  risk: 'read',
  permission: 'calendar:read',
  approval: 'auto',
  requiresIntegration: 'google',
  sideEffect: 'none',
  idempotent: true,
  handler: async (a, ctx) =>
    ctx.services.calendar.availability(
      ctx.userId,
      tz(ctx),
      {
        from: new Date(a.from),
        to: new Date(a.to),
        minMinutes: a.durationMinutes,
        workStart: a.workingHoursStart,
        workEnd: a.workingHoursEnd,
        includeWeekends: a.includeWeekends,
      },
      ctx.signal,
    ),
};

// ── write (approval by default; users may relax it in settings) ─────
const CreateInput = z.object({
  title: z.string().trim().min(1).max(200),
  start: Time,
  end: Time.optional().describe(
    'All-day: last day (inclusive). Timed: end time. Or use durationMinutes.',
  ),
  durationMinutes: z
    .number()
    .int()
    .min(5)
    .max(24 * 60)
    .optional(),
  location: z.string().trim().max(300).optional(),
  description: z.string().trim().max(5000).optional(),
  attendees: Attendees.optional(),
  sendInvites: z.boolean().default(false).describe('Email invitations to attendees'),
});
const CreateOut = Event.extend({ alreadyExisted: z.boolean() });

function describeTimes(
  start: string,
  end: string | undefined,
  minutes: number | undefined,
  zone: string,
) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start))
    return end && end !== start ? `${start} – ${end} (all day)` : `${start} (all day)`;
  const s = DateTime.fromISO(start, { setZone: true }).setZone(zone);
  const e = end
    ? DateTime.fromISO(end, { setZone: true }).setZone(zone)
    : s.plus({ minutes: minutes ?? 60 });
  return `${s.toFormat('ccc d LLL yyyy, HH:mm')}–${e.toFormat('HH:mm')} (${zone})`;
}

export const createEventTool: ToolDefinition<typeof CreateInput, typeof CreateOut> = {
  name: 'calendar.createEvent',
  description:
    'Create an event on the primary Google Calendar. Requires approval unless the user allowed automatic changes.',
  input: CreateInput,
  output: CreateOut,
  risk: 'medium',
  permission: 'calendar:write',
  approval: 'approve',
  relaxable: true,
  requiresIntegration: 'google',
  sideEffect: 'external',
  crossesTrustBoundary: true, // attendees can be invited
  idempotent: true, // client-generated event id
  describeAction: (a, ctx) =>
    `Create event "${a.title}" — ${describeTimes(a.start, a.end, a.durationMinutes, ctx.settings.timezone)}` +
    (a.location ? ` at ${a.location}` : '') +
    (a.attendees?.length
      ? ` with ${a.attendees.join(', ')}${a.sendInvites ? ' (invitations will be emailed)' : ' (no invitations sent)'}`
      : ''),
  handler: async (a, ctx) =>
    ctx.services.calendar.createEvent(ctx.userId, tz(ctx), a, {
      idempotencyKey: ctx.idempotencyKey,
      signal: ctx.signal,
    }),
};

const UpdateInput = z.object({
  eventId: z.string().min(3).max(1024).describe('Event id from calendar.listEvents'),
  title: z.string().trim().min(1).max(200).optional(),
  start: Time.optional(),
  end: Time.optional(),
  durationMinutes: z
    .number()
    .int()
    .min(5)
    .max(24 * 60)
    .optional(),
  location: z.string().trim().max(300).nullable().optional(),
  description: z.string().trim().max(5000).nullable().optional(),
  attendees: Attendees.optional().describe('Replaces the attendee list'),
  sendInvites: z.boolean().default(false).describe('Email attendees about the change'),
});

export const updateEventTool: ToolDefinition<typeof UpdateInput, typeof Event> = {
  name: 'calendar.updateEvent',
  description:
    'Change an existing calendar event (time, title, location, attendees). Requires approval unless relaxed.',
  input: UpdateInput,
  output: Event,
  risk: 'medium',
  permission: 'calendar:write',
  approval: 'approve',
  relaxable: true,
  requiresIntegration: 'google',
  sideEffect: 'external',
  crossesTrustBoundary: true,
  idempotent: true,
  describeAction: async (a, ctx) => {
    let current = a.eventId;
    try {
      const e = await ctx.services.calendar.getEvent(ctx.userId, tz(ctx), a.eventId, ctx.signal);
      current = `"${e.title}" (${e.when})`;
    } catch {
      // fall back to the id
    }
    const changes = [
      a.title ? `title → "${a.title}"` : '',
      a.start
        ? `time → ${describeTimes(a.start, a.end, a.durationMinutes, ctx.settings.timezone)}`
        : '',
      a.location !== undefined ? `location → ${a.location ?? '(none)'}` : '',
      a.attendees ? `attendees → ${a.attendees.join(', ') || '(none)'}` : '',
      a.description !== undefined ? 'description updated' : '',
    ].filter(Boolean);
    return `Update event ${current}: ${changes.join('; ') || 'no changes'}${a.sendInvites ? ' (attendees will be notified)' : ''}`;
  },
  handler: async (a, ctx) => ctx.services.calendar.updateEvent(ctx.userId, tz(ctx), a, ctx.signal),
};

const DeleteInput = z.object({
  eventId: z.string().min(3).max(1024),
  notifyAttendees: z.boolean().default(false),
});
const DeleteOut = z.object({ deleted: z.literal(true), alreadyDeleted: z.boolean() });

export const deleteEventTool: ToolDefinition<typeof DeleteInput, typeof DeleteOut> = {
  name: 'calendar.deleteEvent',
  description: 'Delete a calendar event. Requires approval unless relaxed.',
  input: DeleteInput,
  output: DeleteOut,
  risk: 'medium',
  permission: 'calendar:write',
  approval: 'approve',
  relaxable: true,
  requiresIntegration: 'google',
  sideEffect: 'external',
  crossesTrustBoundary: true,
  idempotent: true,
  describeAction: async (a, ctx) => {
    try {
      const e = await ctx.services.calendar.getEvent(ctx.userId, tz(ctx), a.eventId, ctx.signal);
      return `Delete event "${e.title}" (${e.when})${a.notifyAttendees ? ' and notify attendees' : ''}`;
    } catch {
      return `Delete event ${a.eventId}`;
    }
  },
  handler: async (a, ctx) =>
    ctx.services.calendar.deleteEvent(ctx.userId, a.eventId, a.notifyAttendees, ctx.signal),
};

export const calendarTools: AnyTool[] = [
  listEventsTool,
  checkAvailabilityTool,
  createEventTool,
  updateEventTool,
  deleteEventTool,
] as AnyTool[];
