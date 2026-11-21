import type { Request } from 'express';
import type { z } from 'zod';
import { ValidationError, type ErrorDetail } from '../errors/app-error.js';

export function zodIssuesToDetails(error: z.ZodError, prefix?: string): ErrorDetail[] {
  return error.issues.map((issue) => ({
    path: [prefix, ...issue.path.map(String)].filter(Boolean).join('.') || undefined,
    message: issue.message,
    code: issue.code,
  }));
}

function parseWith<S extends z.ZodType>(schema: S, value: unknown, where: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError('Request validation failed', zodIssuesToDetails(result.error, where));
  }
  return result.data;
}

/** Route helpers: parse + validate, throwing a 400 VALIDATION_ERROR with field details. */
export const parseBody = <S extends z.ZodType>(schema: S, req: Request) =>
  parseWith(schema, req.body ?? {}, 'body');
export const parseQuery = <S extends z.ZodType>(schema: S, req: Request) =>
  parseWith(schema, req.query, 'query');
export const parseParams = <S extends z.ZodType>(schema: S, req: Request) =>
  parseWith(schema, req.params, 'params');
