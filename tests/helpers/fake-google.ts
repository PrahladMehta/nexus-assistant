import { randomUUID } from 'node:crypto';

interface StoredMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  headers: Record<string, string>;
  body: string;
}

const b64url = (s: string) => Buffer.from(s).toString('base64url');

function parseRaw(raw: string) {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const [head, ...rest] = text.split('\r\n\r\n');
  const headers: Record<string, string> = {};
  for (const line of head!.split(/\r\n(?![ \t])/)) {
    const idx = line.indexOf(':');
    headers[line.slice(0, idx).toLowerCase()] = line
      .slice(idx + 1)
      .trim()
      .replace(/\r\n /g, ' ');
  }
  const body = Buffer.from(rest.join('\r\n\r\n').replace(/\r\n/g, ''), 'base64').toString('utf8');
  return { headers, body };
}

/**
 * In-memory Gmail + Google OAuth for tests (via the injected fetchFn).
 * `state.loseNextSendResponse` stores the sent message but fails the HTTP call,
 * reproducing "it was sent but we never heard back".
 */
export function fakeGoogle() {
  const messages = new Map<string, StoredMessage>();
  const drafts = new Map<string, string>(); // draftId → messageId
  const sends: StoredMessage[] = [];
  const requests: { method: string; url: string; body: unknown }[] = [];
  const state = {
    loseNextSendResponse: false,
    failSendsWith: 0,
    tokenEmail: 'me@example.com',
    loseNextInsertResponse: false,
  };
  const events = new Map<string, Record<string, unknown>>();
  const eventRequests: { method: string; url: string; body: unknown }[] = [];

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const meta = (m: StoredMessage) => ({
    id: m.id,
    threadId: m.threadId,
    labelIds: m.labelIds,
    snippet: m.body.slice(0, 100),
    payload: {
      headers: Object.entries(m.headers).map(([name, value]) => ({ name: cap(name), value })),
    },
  });
  const full = (m: StoredMessage) => ({
    ...meta(m),
    payload: {
      mimeType: 'multipart/alternative',
      headers: Object.entries(m.headers).map(([name, value]) => ({ name: cap(name), value })),
      parts: [{ mimeType: 'text/plain', body: { data: b64url(m.body) } }],
    },
  });

  function addInbox(input: {
    from: string;
    subject: string;
    body: string;
    threadId?: string;
    unread?: boolean;
  }) {
    const id = randomUUID().replace(/-/g, '').slice(0, 16);
    const m: StoredMessage = {
      id,
      threadId: input.threadId ?? id,
      labelIds: ['INBOX', ...(input.unread === false ? [] : ['UNREAD'])],
      headers: {
        from: input.from,
        to: state.tokenEmail,
        subject: input.subject,
        date: 'Tue, 10 Feb 2026 09:00:00 +0530',
        'message-id': `<${id}@mail.example>`,
      },
      body: input.body,
    };
    messages.set(id, m);
    return m;
  }

  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const rawBody = init.body ? String(init.body) : '';
    const body = rawBody.startsWith('{')
      ? JSON.parse(rawBody)
      : Object.fromEntries(new URLSearchParams(rawBody));
    requests.push({ method, url: url.toString(), body });

    if (url.host === 'oauth2.googleapis.com' && url.pathname === '/token') {
      if (body.client_secret !== 'google-secret') return json(401, { error: 'invalid_client' });
      const idToken = [
        'x',
        b64url(JSON.stringify({ email: state.tokenEmail, sub: 'google-user-1' })),
        'sig',
      ].join('.');
      return json(200, {
        access_token: 'google-access-token',
        refresh_token: 'google-refresh-token',
        expires_in: 3599,
        scope:
          'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
        id_token: idToken,
      });
    }
    if (url.host === 'oauth2.googleapis.com' && url.pathname === '/revoke') return json(200, {});
    if (url.host === 'www.googleapis.com' && url.pathname.startsWith('/calendar/v3')) {
      if (
        (init.headers as Record<string, string>)?.authorization !== 'Bearer google-access-token'
      ) {
        return json(401, { error: { message: 'Invalid Credentials' } });
      }
      eventRequests.push({ method, url: url.toString(), body });
      return calendarRoute(url, method, body);
    }
    if (url.host !== 'gmail.googleapis.com') throw new TypeError(`unexpected host ${url.host}`);
    if ((init.headers as Record<string, string>)?.authorization !== 'Bearer google-access-token') {
      return json(401, { error: { message: 'Invalid Credentials' } });
    }
    const path = url.pathname.replace('/gmail/v1/users/me', '');

    if (path === '/messages' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const byId = /rfc822msgid:(\S+)/.exec(q)?.[1];
      let list = [...messages.values()];
      if (byId) list = list.filter((m) => m['headers']['message-id'] === `<${byId}>`);
      if (q.includes('in:sent')) list = list.filter((m) => m.labelIds.includes('SENT'));
      else if (q.includes('in:drafts')) list = list.filter((m) => m.labelIds.includes('DRAFT'));
      else list = list.filter((m) => m.labelIds.includes('INBOX'));
      if (q.includes('is:unread')) list = list.filter((m) => m.labelIds.includes('UNREAD'));
      const max = Number(url.searchParams.get('maxResults') ?? 100);
      return json(200, {
        messages: list.slice(0, max).map((m) => ({ id: m.id, threadId: m.threadId })),
      });
    }
    let m = /^\/messages\/([A-Za-z0-9]+)$/.exec(path);
    if (m && method === 'GET') {
      const msg = messages.get(m[1]!);
      return msg ? json(200, meta(msg)) : json(404, { error: { message: 'Not Found' } });
    }
    m = /^\/threads\/([A-Za-z0-9]+)$/.exec(path);
    if (m) {
      const thread = [...messages.values()].filter((x) => x.threadId === m![1]);
      return thread.length
        ? json(200, { id: m[1], messages: thread.map(full) })
        : json(404, { error: { message: 'Not Found' } });
    }
    const store = (raw: string, label: string, threadId?: string) => {
      const parsed = parseRaw(raw);
      const id = randomUUID().replace(/-/g, '').slice(0, 16);
      const msg: StoredMessage = {
        id,
        threadId: threadId ?? id,
        labelIds: [label],
        headers: parsed.headers,
        body: parsed.body,
      };
      messages.set(id, msg);
      return msg;
    };
    if (path === '/drafts' && method === 'POST') {
      const msg = store(body.message.raw, 'DRAFT', body.message.threadId);
      const draftId = `r${msg.id}`;
      drafts.set(draftId, msg.id);
      return json(200, { id: draftId, message: { id: msg.id, threadId: msg.threadId } });
    }
    if (path === '/messages/send' && method === 'POST') {
      if (state.failSendsWith) {
        const status = state.failSendsWith;
        state.failSendsWith = 0;
        return json(status, { error: { message: 'Backend Error' } });
      }
      const msg = store(body.raw, 'SENT', body.threadId);
      sends.push(msg);
      if (state.loseNextSendResponse) {
        state.loseNextSendResponse = false;
        throw new TypeError('socket hang up');
      }
      return json(200, { id: msg.id, threadId: msg.threadId });
    }
    return json(404, { error: { message: `no route ${method} ${path}` } });
  }) as typeof fetch;

  const startMs = (e: Record<string, unknown>) => {
    const st = e.start as { dateTime?: string; date?: string };
    return Date.parse(st.dateTime ?? `${st.date}T00:00:00Z`);
  };
  const endMs = (e: Record<string, unknown>) => {
    const en = e.end as { dateTime?: string; date?: string };
    return Date.parse(en.dateTime ?? `${en.date}T00:00:00Z`);
  };

  function calendarRoute(url: URL, method: string, body: Record<string, unknown>) {
    const path = url.pathname.replace('/calendar/v3', '');
    if (path === '/freeBusy' && method === 'POST') {
      const min = Date.parse(String(body.timeMin));
      const max = Date.parse(String(body.timeMax));
      const busy = [...events.values()]
        .filter(
          (e) =>
            e.status !== 'cancelled' &&
            (e.start as { dateTime?: string }).dateTime &&
            startMs(e) < max &&
            endMs(e) > min,
        )
        .map((e) => ({
          start: (e.start as { dateTime: string }).dateTime,
          end: (e.end as { dateTime: string }).dateTime,
        }));
      return json(200, { calendars: { primary: { busy } } });
    }
    if (path === '/calendars/primary/events' && method === 'GET') {
      const min = Date.parse(url.searchParams.get('timeMin')!);
      const max = Date.parse(url.searchParams.get('timeMax')!);
      const q = url.searchParams.get('q')?.toLowerCase();
      const items = [...events.values()]
        .filter(
          (e) =>
            startMs(e) < max &&
            endMs(e) > min &&
            (!q || String(e.summary).toLowerCase().includes(q)),
        )
        .sort((a, b) => startMs(a) - startMs(b));
      return json(200, { items });
    }
    if (path === '/calendars/primary/events' && method === 'POST') {
      const id = String(body.id ?? randomUUID().replace(/-/g, ''));
      if (events.has(id))
        return json(409, { error: { message: 'The requested identifier already exists.' } });
      const event = {
        ...body,
        id,
        status: 'confirmed',
        htmlLink: `https://calendar.google.com/event?eid=${id}`,
        organizer: { email: state.tokenEmail, self: true },
      };
      events.set(id, event);
      if (state.loseNextInsertResponse) {
        state.loseNextInsertResponse = false;
        throw new TypeError('socket hang up');
      }
      return json(200, event);
    }
    const m = /^\/calendars\/primary\/events\/([^/]+)$/.exec(path);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      const event = events.get(id);
      if (method === 'DELETE') {
        if (!event || event.status === 'cancelled')
          return json(410, { error: { message: 'Resource has been deleted' } });
        event.status = 'cancelled';
        return new Response(null, { status: 204 });
      }
      if (!event) return json(404, { error: { message: 'Not Found' } });
      if (method === 'PATCH') Object.assign(event, body);
      return json(200, event);
    }
    return json(404, { error: { message: `no calendar route ${method} ${path}` } });
  }

  function addEvent(e: {
    title: string;
    start: string;
    end: string;
    description?: string;
    attendees?: string[];
  }) {
    const id = randomUUID().replace(/-/g, '');
    const allDay = /^\d{4}-\d{2}-\d{2}$/.test(e.start);
    const event = {
      id,
      summary: e.title,
      status: 'confirmed',
      description: e.description,
      start: allDay ? { date: e.start } : { dateTime: e.start },
      end: allDay ? { date: e.end } : { dateTime: e.end },
      attendees: e.attendees?.map((email) => ({ email, responseStatus: 'needsAction' })),
      organizer: { email: 'someone@example.com' },
    };
    events.set(id, event);
    return event;
  }

  return {
    fetchFn,
    messages,
    drafts,
    sends,
    requests,
    state,
    addInbox,
    events,
    eventRequests,
    addEvent,
  };
}

function cap(h: string) {
  return h
    .replace(/(^|-)([a-z])/g, (_, d: string, c: string) => d + c.toUpperCase())
    .replace('Message-Id', 'Message-ID');
}
