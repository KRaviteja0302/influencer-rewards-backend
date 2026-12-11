import { Prisma } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { ZodError } from 'zod';
import { logger } from '../lib/logger';
import { MoneyError } from '../lib/money';
import { SmsDeliveryError } from '../lib/sms';
import { ApiError } from '../utils/ApiError';
import { formatZodError } from './validate';

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(ApiError.notFound(`Route ${req.method} ${req.path} not found`));
}

export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof ZodError) return ApiError.validation('Validation failed', formatZodError(err));
  if (err instanceof MoneyError) {
    switch (err.reason) {
      case 'INSUFFICIENT_BUDGET':
      case 'INSUFFICIENT_FUNDS':
        return ApiError.conflict(err.message, { reason: err.reason });
      case 'INVALID_AMOUNT':
        return ApiError.validation(err.message);
      default:
        return ApiError.internal('Ledger invariant violated');
    }
  }
  if (err instanceof multer.MulterError) {
    const messages: Record<string, string> = {
      LIMIT_FILE_SIZE: 'File too large',
      LIMIT_FILE_COUNT: 'Too many files',
      LIMIT_UNEXPECTED_FILE: `Unexpected file field${err.field ? ` "${err.field}"` : ''}`,
    };
    return ApiError.validation(messages[err.code] ?? err.message, { field: err.field, code: err.code });
  }
  if (err instanceof SmsDeliveryError) return new ApiError(502, 'INTERNAL_ERROR', 'Could not send OTP SMS, please retry shortly');
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') return ApiError.conflict('A record with these details already exists', { target: err.meta?.target });
    if (err.code === 'P2025') return ApiError.notFound('Record not found');
    if (err.code === 'P2003') return ApiError.badRequest('Related record does not exist');
  }
  if (err instanceof Prisma.PrismaClientInitializationError) {
    return new ApiError(503, 'INTERNAL_ERROR', 'Database unavailable');
  }
  const e = err as { type?: string; status?: number; statusCode?: number };
  if (e?.type === 'entity.parse.failed') return ApiError.badRequest('Malformed JSON body');
  if (e?.type === 'entity.too.large') return new ApiError(413, 'BAD_REQUEST', 'Request body too large');
  return ApiError.internal();
}

/** Express identifies error middleware by its 4-argument signature, so `_next` must stay. */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  const apiErr = toApiError(err);
  if (apiErr.status >= 500) {
    logger.error({ err, path: req.path, method: req.method, requestId: req.requestId }, 'request failed');
  } else {
    logger.debug({ code: apiErr.code, path: req.path }, apiErr.message);
  }
  const body: { success: false; error: { code: string; message: string; details?: unknown } } = {
    success: false,
    error: { code: apiErr.code, message: apiErr.message },
  };
  if (apiErr.details !== undefined) body.error.details = apiErr.details;
  if (res.headersSent) return;
  res.status(apiErr.status).json(body);
}
