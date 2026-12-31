import type { RequestHandler } from 'express';
import type { Pool } from 'pg';
import { HttpError } from './http.js';

// One second of elapsed database time earns one token. Preserve fractions
// across debits, and never move the timestamp backwards if requests race.
async function takeCreateToken(pool: Pool, owner: string): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO task_create_buckets AS bucket (owner_id, tokens, refilled_at)
     VALUES ($1, 19, statement_timestamp())
     ON CONFLICT (owner_id) DO UPDATE SET
       tokens = least(20, bucket.tokens + greatest(0,
         extract(epoch FROM excluded.refilled_at - bucket.refilled_at))) - 1,
       refilled_at = greatest(bucket.refilled_at, excluded.refilled_at)
     WHERE bucket.tokens + greatest(0,
       extract(epoch FROM excluded.refilled_at - bucket.refilled_at)) >= 1`,
    [owner],
  );
  // A rejected attempt does not update either field or delay the next refill.
  return result.rowCount === 1;
}

export function taskLimit(pool: Pool, operation: 'create' | 'import'): RequestHandler {
  return async (_req, res, next) => {
    const owner: string = res.locals.ownerId;
    if (operation === 'create') {
      if (await takeCreateToken(pool, owner)) return next();
      // Retry-After uses whole seconds. The next token takes at most one.
      res.set('Retry-After', '1');
      throw new HttpError(429, 'RATE_LIMIT', 'Try again later.');
    }
    // Bulk guest imports retain their independent five-batch window.
    const allowed = await pool.query(
      `INSERT INTO task_rate_limits AS limits (owner_id, operation, resets_at, attempts)
       VALUES ($1, $2, now() + interval '60 seconds', 1)
       ON CONFLICT (owner_id, operation) DO UPDATE SET
         attempts = CASE WHEN limits.resets_at <= now() THEN 1 ELSE limits.attempts + 1 END,
         resets_at = CASE WHEN limits.resets_at <= now() THEN excluded.resets_at ELSE limits.resets_at END
       WHERE limits.resets_at <= now() OR limits.attempts < $3`,
      [owner, operation, 5],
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
