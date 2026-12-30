import { createHash } from 'node:crypto';
import type { ErrorRequestHandler, RequestHandler } from 'express';

export function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

export function invalid(message: string, field?: string): never {
  throw new HttpError(400, 'INVALID_REQUEST', message, field);
}

export function validBody(body: unknown, fields: string[]): body is Record<string, unknown> {
  return (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    Object.keys(body).every((key) => fields.includes(key))
  );
}

export const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof HttpError) {
    const { status, code, message, field } = error;
    res.status(status).json({ code, message, field });
    return;
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof error.status === 'number' &&
    error.status >= 400 &&
    error.status < 500
  ) {
    res.status(400).json({ code: 'INVALID_REQUEST', message: 'Invalid request.' });
    return;
  }
  res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Could not process the request.' });
};

export function limit(max: number): RequestHandler {
  const counts = new Map<string, number>();
  let until = Date.now() + 60000;
  return (req, res, next) => {
    if (Date.now() >= until) {
      counts.clear();
      until = Date.now() + 60000;
    }
    const key = req.ip ?? '';
    const n = (counts.get(key) ?? 0) + 1;
    if (n > max || (!counts.has(key) && counts.size >= 10000)) {
      res.set('Retry-After', String(Math.ceil((until - Date.now()) / 1000)));
      throw new HttpError(429, 'RATE_LIMIT', 'Try again later.');
    }
    counts.set(key, n);
    next();
  };
}
