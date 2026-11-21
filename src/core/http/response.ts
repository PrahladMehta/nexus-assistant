import type { Request, Response } from 'express';
import type { ErrorCode, ErrorDetail } from '../errors/app-error.js';

export interface PaginationMeta {
  limit: number;
  nextCursor: string | null;
}

export interface SuccessBody<T> {
  data: T;
  meta: { requestId: string; pagination?: PaginationMeta };
}

export interface ErrorBody {
  error: { code: ErrorCode; message: string; details?: ErrorDetail[] };
  meta: { requestId: string };
}

export function requestIdOf(req: Request): string {
  return String(req.id ?? '');
}

export function sendOk<T>(req: Request, res: Response, data: T, status = 200): void {
  const body: SuccessBody<T> = { data, meta: { requestId: requestIdOf(req) } };
  res.status(status).json(body);
}

export function sendCreated<T>(req: Request, res: Response, data: T): void {
  sendOk(req, res, data, 201);
}

export function sendNoContent(res: Response): void {
  res.status(204).end();
}

export function sendPage<T>(
  req: Request,
  res: Response,
  data: T[],
  pagination: PaginationMeta,
): void {
  const body: SuccessBody<T[]> = { data, meta: { requestId: requestIdOf(req), pagination } };
  res.status(200).json(body);
}

export function sendError(
  req: Request,
  res: Response,
  status: number,
  code: ErrorCode,
  message: string,
  details?: ErrorDetail[],
): void {
  const body: ErrorBody = {
    error: { code, message, ...(details?.length ? { details } : {}) },
    meta: { requestId: requestIdOf(req) },
  };
  res.status(status).json(body);
}
