import { randomUUID } from 'node:crypto';
import express, { type Express, type Request, type RequestHandler } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { Client as QStashClient } from '@upstash/qstash';
import type { Config } from './config/env.js';
import type { Database } from './db/client.js';
import type { Clock } from './core/time/clock.js';
import type { Logger } from './core/logging/logger.js';
import { createErrorHandler, notFoundHandler } from './core/http/error-handler.js';
import { sendOk } from './core/http/response.js';
import { originCheck } from './core/security/origin-check.js';
import {
  RateLimiter,
  clientIp,
  hashKeyPart,
  rateLimitMiddleware,
} from './core/security/rate-limiter.js';
import { AuditService } from './modules/audit/audit.service.js';
import { AuthService } from './modules/auth/auth.service.js';
import { authOf, requireAuth } from './modules/auth/auth.middleware.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { UsersService } from './modules/users/users.service.js';
import { usersRoutes } from './modules/users/users.routes.js';
import { SettingsService } from './modules/settings/settings.service.js';
import { settingsRoutes } from './modules/settings/settings.routes.js';
import { ConversationsService } from './modules/conversations/conversations.service.js';
import { conversationsRoutes } from './modules/conversations/conversations.routes.js';
import { healthRoutes } from './modules/health/health.routes.js';
import { InlineDispatcher, QStashDispatcher, type Dispatcher } from './modules/jobs/dispatcher.js';
import { HandlerRegistry } from './modules/jobs/handler-registry.js';
import { OutboxService } from './modules/jobs/outbox.service.js';
import { EventProcessor, type EventProcessorOptions } from './modules/jobs/event-processor.js';
import { ScheduledJobsService } from './modules/jobs/scheduled-jobs.service.js';
import { ReconciliationService } from './modules/jobs/reconciliation.service.js';
import {
  DisabledWebhookVerifier,
  QStashWebhookVerifier,
  type WebhookVerifier,
} from './modules/jobs/webhook-verifier.js';
import { webhooksRoutes } from './modules/jobs/webhooks.routes.js';
import { systemPingEventHandler, systemPingJobType } from './modules/jobs/system.handlers.js';
import type { LlmClient } from './modules/agent/llm/client.js';
import { createLlmClient } from './modules/agent/llm/factory.js';
import type { LlmCallRecord } from './modules/agent/llm/types.js';
import { LlmKeysService } from './modules/llm-keys/llm-keys.service.js';
import { llmKeysRoutes } from './modules/llm-keys/llm-keys.routes.js';
import { notionRoutes } from './modules/notion/notion.routes.js';
import { ToolRegistry } from './modules/agent/tools/registry.js';
import { conversationSearchTool, systemTimeTool } from './modules/agent/tools/builtin.js';
import type { IntegrationProvider } from './modules/agent/tools/types.js';
import { AgentRunner } from './modules/agent/runner.js';
import { AgentService } from './modules/agent/agent.service.js';
import { agentRoutes, approvalsRoutes } from './modules/agent/agent.routes.js';
import { ExpensesService } from './modules/expenses/expenses.service.js';
import { expensesRoutes } from './modules/expenses/expenses.routes.js';
import { expenseTools } from './modules/expenses/expenses.tools.js';
import { RemindersService } from './modules/reminders/reminders.service.js';
import { remindersRoutes } from './modules/reminders/reminders.routes.js';
import { reminderTools } from './modules/reminders/reminders.tools.js';
import { SecretBox, parseKeyring } from './core/security/crypto.js';
import { SafeFetcher } from './core/security/safe-fetch.js';
import { IntegrationsService } from './modules/integrations/integrations.service.js';
import { integrationsRoutes } from './modules/integrations/integrations.routes.js';
import { googleProvider, notionProvider } from './modules/integrations/oauth-providers.js';
import { NotionService } from './modules/notion/notion.service.js';
import { notionTools, webReadTool } from './modules/notion/notion.tools.js';
import { WebReader } from './modules/web/web-reader.js';
import { GmailService } from './modules/gmail/gmail.service.js';
import { gmailTools } from './modules/gmail/gmail.tools.js';
import { CalendarService } from './modules/calendar/calendar.service.js';
import { calendarTools } from './modules/calendar/calendar.tools.js';
import { createEmbedder, type Embedder } from './modules/memory/embeddings.js';
import { KnowledgeService, MemoryService } from './modules/memory/memory.service.js';
import { memoryTools } from './modules/memory/memory.tools.js';
import { memoryRoutes } from './modules/memory/memory.routes.js';
import { DigestService } from './modules/digest/digest.service.js';
import { notionWebhookRoutes } from './modules/notion/notion-webhook.routes.js';
import { LangfuseExporter } from './core/observability/langfuse.js';
import { flushTracing, httpTracing, setupTracing } from './core/observability/tracing.js';
import { waitUntil } from '@vercel/functions';
import { ValidationError } from './core/errors/app-error.js';
import { DateTime } from 'luxon';

export interface AppDeps {
  config: Config;
  db: Database;
  clock: Clock;
  logger: Logger;
  /** Overrides for tests. */
  dispatcher?: Dispatcher;
  webhookVerifier?: WebhookVerifier;
  processorOptions?: Partial<EventProcessorOptions>;
  llm?: LlmClient;
  /** HTTP client for provider APIs (OAuth token endpoints, Notion). */
  fetchFn?: typeof fetch;
  /** SSRF-safe fetcher for user-supplied URLs. */
  webFetcher?: SafeFetcher;
  /** Gmail Message-ID lookup back-off (tests shorten it). */
  gmailLookupDelaysMs?: number[];
  embedder?: Embedder;
}

export interface Services {
  audit: AuditService;
  auth: AuthService;
  users: UsersService;
  settings: SettingsService;
  conversations: ConversationsService;
  registry: HandlerRegistry;
  dispatcher: Dispatcher;
  outbox: OutboxService;
  processor: EventProcessor;
  scheduledJobs: ScheduledJobsService;
  reconciler: ReconciliationService;
  llm: LlmClient;
  llmKeys: LlmKeysService;
  tools: ToolRegistry;
  runner: AgentRunner;
  agent: AgentService;
  expenses: ExpensesService;
  reminders: RemindersService;
  integrations: IntegrationsService;
  notion: NotionService;
  web: WebReader;
  gmail: GmailService;
  calendar: CalendarService;
  memory: MemoryService;
  knowledge: KnowledgeService;
  digest: DigestService;
}

const REQUEST_ID_SHAPE = /^[A-Za-z0-9._-]{8,64}$/;

function emailOf(req: Request): string {
  const raw = (req.body as { email?: unknown } | undefined)?.email;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function createDispatcher(deps: AppDeps): Dispatcher {
  if (deps.dispatcher) return deps.dispatcher;
  const { jobs } = deps.config;
  if (jobs.dispatcher === 'qstash') {
    const client = new QStashClient({ token: jobs.qstash.token, baseUrl: jobs.qstash.url });
    return new QStashDispatcher(client, jobs.webhookUrl, deps.clock);
  }
  return new InlineDispatcher(deps.clock, (err, id) =>
    deps.logger.error({ err, eventId: id }, 'inline event processing failed'),
  );
}

function createWebhookVerifier(deps: AppDeps): WebhookVerifier {
  if (deps.webhookVerifier) return deps.webhookVerifier;
  const { jobs } = deps.config;
  return jobs.signingKeys
    ? new QStashWebhookVerifier(jobs.signingKeys, jobs.webhookUrl)
    : new DisabledWebhookVerifier();
}

/** Composition root: wires every service. Everything external is injected for tests. */
export function buildServices(deps: AppDeps): Services {
  const { db, clock, logger } = deps;
  const registry = new HandlerRegistry();
  const dispatcher = createDispatcher(deps);
  const outbox = new OutboxService(db, dispatcher, clock, logger);
  const processor = new EventProcessor(db, clock, logger, registry, outbox, deps.processorOptions);
  const scheduledJobs = new ScheduledJobsService(db, clock, outbox, registry);
  const reconciler = new ReconciliationService(db, clock, logger, outbox, scheduledJobs);

  registry
    .registerEvent(scheduledJobs.eventHandler())
    .registerEvent(systemPingEventHandler(db, clock))
    .registerJobType(systemPingJobType);

  if (dispatcher instanceof InlineDispatcher) dispatcher.attach((id) => processor.process(id));

  const settings = new SettingsService(db, clock);
  const conversations = new ConversationsService(db, clock);
  const obsCfg = deps.config.observability;
  setupTracing({
    endpoint: obsCfg.otlpEndpoint,
    serviceName: obsCfg.serviceName,
    environment: deps.config.appEnv,
    headers: obsCfg.otlpHeaders,
  });
  const langfuse = obsCfg.langfuse ? new LangfuseExporter(obsCfg.langfuse, logger) : null;
  const llmObserver = (record: LlmCallRecord) => {
    // Failed attempts (429 rate limits, 5xx overloads, timeouts) are worth seeing at the
    // default log level; successful calls stay at debug.
    if (record.error) logger.warn({ llm: record }, `llm call failed (${record.error.kind})`);
    else logger.debug({ llm: record }, 'llm call');
    langfuse?.llmCall(record);
  };
  const llm = deps.llm ?? createLlmClient(deps.config.llm, { observer: llmObserver });

  // Agent tools: each module registers its own; the harness never changes.
  const expenses = new ExpensesService(db, clock, settings);
  const tools = new ToolRegistry().register(systemTimeTool).register(conversationSearchTool);
  for (const tool of expenseTools) tools.register(tool);
  const reminders = new RemindersService(
    db,
    clock,
    logger,
    settings,
    scheduledJobs,
    (events) => outbox.flush(events),
    conversations,
  );
  registry.registerJobType(reminders.jobType());
  for (const tool of reminderTools) tools.register(tool);

  const box = new SecretBox(
    parseKeyring(deps.config.encryption.keys, deps.config.encryption.current),
  );
  // Bring your own key: each user's runs use their own provider key (LangChain adapters).
  const llmKeys = new LlmKeysService(db, clock, box, {
    client: {
      timeoutMs: deps.config.llm.timeoutMs,
      maxRetries: deps.config.llm.maxRetries,
      observer: llmObserver,
    },
    fallback: deps.config.llmRequireUserKey ? null : llm,
    fetchFn: deps.fetchFn,
  });
  const integrations = new IntegrationsService(db, clock, logger, box, {
    callbackBaseUrl: deps.config.integrations.callbackBaseUrl,
    allowedReturnOrigins: [...deps.config.corsOrigins, deps.config.publicBaseUrl].map(
      (o) => new URL(o).origin,
    ),
    fetchFn: deps.fetchFn,
  });
  if (deps.config.integrations.notion)
    integrations.registerProvider(notionProvider(deps.config.integrations.notion));
  if (deps.config.integrations.google)
    integrations.registerProvider(googleProvider(deps.config.integrations.google));
  const notion = new NotionService(integrations, logger, {
    baseUrl: deps.config.integrations.notion?.apiBaseUrl ?? 'https://api.notion.com/v1',
    fetchFn: deps.fetchFn,
  });
  const web = new WebReader(deps.webFetcher ?? new SafeFetcher());
  for (const tool of notionTools) tools.register(tool);
  tools.register(webReadTool);

  const gmail = new GmailService(integrations, logger, {
    fetchFn: deps.fetchFn,
    lookupDelaysMs: deps.gmailLookupDelaysMs,
  });
  for (const tool of gmailTools) tools.register(tool);
  const calendar = new CalendarService(integrations, deps.fetchFn);
  for (const tool of calendarTools) tools.register(tool);

  const embedder = deps.embedder ?? createEmbedder(deps.config, deps.fetchFn);
  const memory = new MemoryService(db, clock, logger, embedder);
  const knowledge = new KnowledgeService(db, logger, embedder);
  for (const tool of memoryTools) tools.register(tool);
  reconciler.addExtension('memoryEmbeddings', () => memory.embedMissing());

  const digest = new DigestService({
    db,
    clock,
    logger,
    settings,
    conversations,
    expenses,
    reminders,
    integrations,
    calendar,
    gmail,
    jobs: scheduledJobs,
    outbox,
  });
  registry.registerJobType(digest.jobType());
  settings.addValidator(async (userId, patch) => {
    if (
      patch.digestChannels?.includes('email') &&
      !(await integrations.connected(userId)).has('google')
    ) {
      throw new ValidationError('Email digests need a connected Google account', [
        { path: 'digestChannels', message: 'Connect Google first' },
      ]);
    }
  });
  settings.onUpdated(async (userId, saved) => {
    await digest.syncSchedule(userId, saved);
  });

  // Email reminders go to the user's own Google address (no approval: it's to themselves).
  reminders.registerChannel({
    name: 'email',
    deliver: async ({ reminder, occurrenceAt, attempt }) => {
      const to = (await integrations.metadata(reminder.userId, 'google')).email;
      if (typeof to !== 'string') throw new Error('Connected Google account has no email address');
      const when = DateTime.fromJSDate(occurrenceAt, { zone: reminder.timezone }).toFormat(
        'ccc d LLL, HH:mm',
      );
      await gmail.send(
        reminder.userId,
        {
          to: [to],
          subject: `Reminder: ${reminder.title}`,
          body: [
            reminder.title,
            ...(reminder.notes ? [reminder.notes] : []),
            `Due ${when}`,
            '',
            '— Jarvis',
          ].join('\n'),
        },
        { idempotencyKey: `reminder:${reminder.id}:${occurrenceAt.toISOString()}`, attempt },
      );
    },
  });
  reminders.setChannelValidator(async (userId, channels) => {
    if (channels.includes('email') && !(await integrations.connected(userId)).has('google')) {
      throw new ValidationError('Email reminders need a connected Google account', [
        { path: 'channels', message: 'Connect Google first' },
      ]);
    }
  });
  const connectedIntegrations = (userId: string): Promise<ReadonlySet<IntegrationProvider>> =>
    integrations.connected(userId);
  const runner = new AgentRunner({
    db,
    clock,
    logger,
    llmFor: (userId) => llmKeys.clientFor(userId),
    registry: tools,
    settings,
    conversations,
    outbox,
    toolServices: {
      conversations,
      expenses,
      reminders,
      notion,
      web,
      gmail,
      calendar,
      memory,
      knowledge,
    },
    afterDrive: async () => {
      await Promise.all([langfuse?.flush(), flushTracing()]);
    },
    memories: async (userId, query) =>
      (await memory.relevant(userId, query, 8)).map((m) => ({ kind: m.kind, content: m.content })),
    config: deps.config.agent,
    connectedIntegrations,
  });
  const agent = new AgentService(
    db,
    clock,
    logger,
    runner,
    conversations,
    outbox,
    deps.config.agent,
  );
  registry.registerEvent(agent.continueHandler());
  reconciler.addExtension('agent', () => agent.reconcile());

  return {
    audit: new AuditService(db),
    auth: new AuthService(db, clock, deps.config.auth),
    users: new UsersService(db, clock),
    settings,
    conversations,
    registry,
    dispatcher,
    outbox,
    processor,
    scheduledJobs,
    reconciler,
    llm,
    llmKeys,
    tools,
    runner,
    agent,
    expenses,
    reminders,
    integrations,
    notion,
    web,
    gmail,
    calendar,
    memory,
    knowledge,
    digest,
  };
}

export function buildApplication(deps: AppDeps): { app: Express; services: Services } {
  const { config, db, clock, logger } = deps;
  const services = buildServices(deps);
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  // ── Cross-cutting middleware ────────────────────────────────────
  app.use(
    pinoHttp({
      logger,
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id =
          typeof incoming === 'string' && REQUEST_ID_SHAPE.test(incoming)
            ? incoming
            : `req_${randomUUID()}`;
        res.setHeader('X-Request-Id', id);
        return id;
      },
      // Keep request logs small: no headers (they hold cookies/tokens and are noisy).
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          url: req.url,
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      customLogLevel: (_req, res, err) =>
        err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      autoLogging: { ignore: (req) => req.url === '/api/health' },
    }),
  );
  // Correlation context + one span per request; on Vercel, flush spans after the response.
  app.use(
    httpTracing(() => {
      if (config.isVercel) waitUntil(flushTracing());
    }),
  );
  app.use(helmet());

  // Webhooks: server-to-server, signature-verified over the RAW body — mounted before
  // CORS/origin checks and the JSON parser.
  app.use(
    '/api/webhooks',
    webhooksRoutes({
      verifier: createWebhookVerifier(deps),
      processor: services.processor,
      reconciler: services.reconciler,
      audit: services.audit,
    }),
  );
  app.use(
    '/api/webhooks',
    notionWebhookRoutes({
      verificationToken: config.integrations.notionWebhookToken,
      revealTokenInLogs: config.appEnv === 'local',
      logger,
      audit: services.audit,
    }),
  );

  const allowedOrigins = [...config.corsOrigins, config.publicBaseUrl];
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || allowedOrigins.includes(origin)),
      credentials: true,
      exposedHeaders: [
        'X-Request-Id',
        'RateLimit-Limit',
        'RateLimit-Remaining',
        'RateLimit-Reset',
        'Retry-After',
      ],
      maxAge: 600,
    }),
  );
  app.use(originCheck(allowedOrigins));
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  // ── Guards ──────────────────────────────────────────────────────
  const limiter = new RateLimiter(db, clock);
  const rl = config.rateLimits;
  const authGuard = requireAuth(services.auth, config.auth);
  const apiRateLimit = rateLimitMiddleware(
    limiter,
    'api:user',
    rl.api,
    (req) => req.auth?.userId ?? null,
    clock,
  );
  const guards: RequestHandler[] = [authGuard, apiRateLimit];

  // ── Routes ──────────────────────────────────────────────────────
  const api = express.Router();
  // API responses are per-user and often sensitive: never cache them.
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  api.use('/health', healthRoutes({ db }));
  api.use(
    '/auth',
    authRoutes({
      auth: services.auth,
      users: services.users,
      config: config.auth,
      requireAuth: authGuard,
      apiRateLimit,
      loginRateLimits: [
        rateLimitMiddleware(limiter, 'login:ip', rl.loginPerIp, (req) => clientIp(req), clock),
        rateLimitMiddleware(
          limiter,
          'login:acct',
          rl.login,
          (req) => hashKeyPart(`${clientIp(req)}|${emailOf(req)}`),
          clock,
        ),
      ],
      registerRateLimit: rateLimitMiddleware(
        limiter,
        'register:ip',
        rl.register,
        (req) => clientIp(req),
        clock,
      ),
    }),
  );
  api.use('/users', usersRoutes({ users: services.users, guards }));
  api.use('/settings', settingsRoutes({ settings: services.settings, guards }));
  api.use('/conversations', conversationsRoutes({ conversations: services.conversations, guards }));

  api.use(
    '/agent',
    agentRoutes({
      agent: services.agent,
      guards,
      runRateLimit: rateLimitMiddleware(
        limiter,
        'agent:run',
        rl.agentRun,
        (req) => req.auth?.userId ?? null,
        clock,
      ),
    }),
  );
  api.use('/approvals', approvalsRoutes({ agent: services.agent, guards }));
  api.use('/expenses', expensesRoutes({ expenses: services.expenses, guards }));
  api.use('/reminders', remindersRoutes({ reminders: services.reminders, guards }));
  api.use('/integrations', integrationsRoutes({ integrations: services.integrations, guards }));
  api.use(
    '/notion',
    notionRoutes({ notion: services.notion, integrations: services.integrations, guards }),
  );
  api.use('/llm-keys', llmKeysRoutes({ llmKeys: services.llmKeys, guards }));
  api.use('/memories', memoryRoutes({ memory: services.memory, guards }));
  const digestRouter = express.Router();
  digestRouter.use(...guards);
  /** Builds today's digest without delivering it. */
  digestRouter.get('/preview', async (req, res) => {
    sendOk(req, res, { digest: await services.digest.build(authOf(req).userId) });
  });
  api.use('/digest', digestRouter);

  app.use('/api', api);
  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return { app, services };
}

export function createApp(deps: AppDeps): Express {
  return buildApplication(deps).app;
}
