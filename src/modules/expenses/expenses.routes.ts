import { Router, type RequestHandler } from 'express';
import { csvRow } from '../../core/csv.js';
import { ValidationError } from '../../core/errors/app-error.js';
import { requestContext } from '../../core/http/request-context.js';
import { sendCreated, sendNoContent, sendOk } from '../../core/http/response.js';
import { parseBody, parseParams, parseQuery } from '../../core/http/validate.js';
import { authOf } from '../auth/auth.middleware.js';
import type { ExpensesService } from './expenses.service.js';
import {
  CreateCategoryBody,
  CreateExpenseBody,
  ExpenseIdParams,
  ListExpensesQuery,
  SummaryQuery,
  UpdateExpenseBody,
} from './expenses.validation.js';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const CSV_COLUMNS = [
  'date',
  'amount',
  'currency',
  'category',
  'description',
  'merchant',
  'payment_method',
  'tags',
  'notes',
  'id',
];

export function expensesRoutes(deps: {
  expenses: ExpensesService;
  guards: RequestHandler[];
}): Router {
  const router = Router();
  const svc = deps.expenses;
  router.use(...deps.guards);

  router.post('/', async (req, res) => {
    const body = parseBody(CreateExpenseBody, req);
    const key = req.get('idempotency-key') ?? null;
    if (key !== null && !IDEMPOTENCY_KEY.test(key))
      throw new ValidationError('Invalid Idempotency-Key header');
    const { expense, created } = await svc.create(authOf(req).userId, body, {
      source: 'api',
      idempotencyKey: key,
    });
    if (created) sendCreated(req, res, { expense });
    else sendOk(req, res, { expense });
  });

  router.get('/', async (req, res) => {
    const query = parseQuery(ListExpensesQuery, req);
    const page = await svc.list(authOf(req).userId, query);
    res.status(200).json({
      data: page.items,
      meta: {
        requestId: String(req.id ?? ''),
        pagination: { limit: query.limit, nextCursor: page.nextCursor },
        ...(page.range ? { range: page.range } : {}),
      },
    });
  });

  // Static paths before /:id.
  router.get('/summary', async (req, res) => {
    sendOk(req, res, {
      summary: await svc.summary(authOf(req).userId, parseQuery(SummaryQuery, req)),
    });
  });

  router.get('/export', async (req, res) => {
    const query = parseQuery(SummaryQuery, req);
    const userId = authOf(req).userId;
    const batches = svc.exportBatches(userId, query);
    // Pull the first batch before sending headers so validation/DB errors still get a JSON error.
    const first = await batches.next();
    const label = query.period ?? `${query.from ?? 'start'}_${query.to ?? 'today'}`;
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="expenses-${label}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.write(`\uFEFF${csvRow(CSV_COLUMNS)}`); // BOM so Excel detects UTF-8
    const write = (items: Awaited<ReturnType<typeof svc.get>>[]) => {
      for (const e of items) {
        res.write(
          csvRow([
            e.spentOn,
            e.amount,
            e.currency,
            e.category.name,
            e.description,
            e.merchant,
            e.paymentMethod,
            e.tags,
            e.notes,
            e.id,
          ]),
        );
      }
    };
    try {
      if (!first.done) write(first.value);
      for await (const batch of batches) write(batch);
      res.end();
    } catch (err) {
      req.log?.error({ err }, 'expense export failed mid-stream');
      res.destroy(err as Error);
    }
  });

  router.get('/categories', async (req, res) => {
    sendOk(req, res, { categories: await svc.categories(authOf(req).userId) });
  });

  router.post('/categories', async (req, res) => {
    const { name } = parseBody(CreateCategoryBody, req);
    sendCreated(req, res, { category: await svc.createCategory(authOf(req).userId, name) });
  });

  router.get('/:id', async (req, res) => {
    const { id } = parseParams(ExpenseIdParams, req);
    sendOk(req, res, { expense: await svc.get(authOf(req).userId, id) });
  });

  router.patch('/:id', async (req, res) => {
    const { id } = parseParams(ExpenseIdParams, req);
    const body = parseBody(UpdateExpenseBody, req);
    sendOk(req, res, {
      expense: await svc.update(authOf(req).userId, id, body, requestContext(req), {
        type: 'user',
      }),
    });
  });

  router.delete('/:id', async (req, res) => {
    const { id } = parseParams(ExpenseIdParams, req);
    await svc.remove(authOf(req).userId, id, requestContext(req), { type: 'user' });
    sendNoContent(res);
  });

  return router;
}
