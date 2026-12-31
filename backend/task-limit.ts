import type { RequestHandler } from 'express';
import type { Pool } from 'pg';
import { HttpError } from './http.js';

export function taskLimit(pool: Pool, operation: 'create' | 'import'): RequestHandler {
  const maximum = operation === 'create' ? 60 : 5;
  return async (_req, res, next) => {
    const owner: string = res.locals.ownerId;
    // Count attempts independently of task transactions. PostgreSQL serializes
    // concurrent admissions across devices and API processes on the same row.
    const allowed = await pool.query(
      `INSERT INTO task_rate_limits AS limits (owner_id, operation, resets_at, attempts)
       VALUES ($1, $2, now() + interval '60 seconds', 1)
       ON CONFLICT (owner_id, operation) DO UPDATE SET
         attempts = CASE WHEN limits.resets_at <= now() THEN 1 ELSE limits.attempts + 1 END,
         resets_at = CASE WHEN limits.resets_at <= now() THEN excluded.resets_at ELSE limits.resets_at END
       WHERE limits.resets_at <= now() OR limits.attempts < $3`,
      [owner, operation, maximum],
    );
    if (allowed.rowCount) return next();

    const { rows } = await pool.query(
      `SELECT greatest(1, ceil(extract(epoch FROM resets_at - now()))) AS seconds
       FROM task_rate_limits WHERE owner_id=$1 AND operation=$2`,
      [owner, operation],
    );
    res.set('Retry-After', String(rows[0].seconds));
    throw new HttpError(429, 'RATE_LIMIT', 'Try again later.');
  };
}
