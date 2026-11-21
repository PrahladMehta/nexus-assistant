import type { ErrorRequestHandler, RequestHandler } from 'express';
import { z } from 'zod';
import { AppError, RateLimitedError } from '../errors/app-error.js';
import type { Logger } from '../logging/logger.js';
import { sendError } from './response.js';
import { zodIssuesToDetails } from './validate.js';

export const notFoundHandler: RequestHandler = (req, res) => {
  sendError(req, res, 404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`);
};

interface HttpLikeError {
  type?: string;
  status?: number;
  statusCode?: number;
}

/**
 * Central error handler: known errors map to their envelope; everything else is logged
 * with the request id and returned as a generic INTERNAL error (no stack, no internals).
 */
export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (err: unknown, req, res, _next) => {
    if (res.headersSent) {
      req.log?.error({ err }, 'error after headers were sent');
      return;
    }

    if (err instanceof RateLimitedError) {
      res.setHeader('Retry-After', String(err.retryAfterSec));
    }
    if (err instanceof AppError) {
      if (err.status >= 500) (req.log ?? logger).error({ err }, err.message);
      sendError(req, res, err.status, err.code, err.message, err.details);
      return;
    }
    if (err instanceof z.ZodError) {
      sendError(
        req,
        res,
        400,
        'VALIDATION_ERROR',
        'Request validation failed',
        zodIssuesToDetails(err),
      );
      return;
    }

    // body-parser errors
    const httpErr = err as HttpLikeError;
    if (httpErr?.type === 'entity.parse.failed') {
      sendError(req, res, 400, 'VALIDATION_ERROR', 'Malformed JSON body');
      return;
    }
    if (httpErr?.type === 'entity.too.large') {
      sendError(req, res, 413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
      return;
    }
    if (httpErr?.type === 'encoding.unsupported' || httpErr?.type === 'charset.unsupported') {
      sendError(req, res, 415, 'VALIDATION_ERROR', 'Unsupported content encoding');
      return;
    }

    (req.log ?? logger).error({ err }, 'unhandled error');
    sendError(req, res, 500, 'INTERNAL', 'An unexpected error occurred');
  };
}
