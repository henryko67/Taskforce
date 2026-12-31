import { randomBytes } from 'node:crypto';
import type { Express, Request, Response, RequestHandler } from 'express';
import type { Pool, PoolClient } from 'pg';
import { checkIdentity, verifyIdentity } from '../identity.js';
import { transaction } from './db.js';
import { hash, HttpError, invalid, limit, validBody } from './http.js';

type Session = {
  id: string;
  uid: string;
  outbox_key: string;
  email: string;
  auth_time: string;
  stale: boolean;
  revision: string;
};
const denied = () => new HttpError(401, 'UNAUTHORIZED', 'Sign in again.');
const cookie = (req: Request) =>
  req.headers.cookie?.match(/(?:^|;\s*)__session=([a-f0-9]{64})(?:;|$)/)?.[1];
const csrf = (value: string) => hash('csrf:' + value);
const options = (req: Request) => ({
  httpOnly: true,
  sameSite: 'lax' as const,
  path: '/',
  secure: req.secure || !['localhost', '127.0.0.1', '[::1]'].includes(req.hostname),
});

export function digest(req: Request): string {
  return hash(cookie(req) ?? '');
}

export async function lookup(pool: Pool, key: string): Promise<Session | undefined> {
  const {
    rows: [session],
  } = await pool.query<Session>(
    `SELECT o.id, o.uid, o.outbox_key, o.email, o.revision, s.auth_time,
            s.checked_at < now() - interval '1 minute' AS stale
     FROM sessions s JOIN owners o ON s.owner_id=o.id
     WHERE s.digest=$1 AND s.expires_at > now()`,
    [key],
  );
  if (!session?.stale) return session;
  if (!(await checkIdentity(session.uid, Number(session.auth_time)))) {
    await pool.query('DELETE FROM sessions WHERE digest=$1', [key]);
    return;
  }
  const checked = await pool.query(
    'UPDATE sessions SET checked_at=now() WHERE digest=$1 AND expires_at>now()',
    [key],
  );
  return checked.rowCount ? session : undefined;
}

export async function lockSession(client: PoolClient, id: string, key: string): Promise<void> {
  // Serialize receipts and revision changes per account, always before locking sessions.
  await client.query('SELECT id FROM owners WHERE id=$1 FOR UPDATE', [id]);
  const result = await client.query(
    'SELECT 1 FROM sessions WHERE digest=$1 AND owner_id=$2 AND expires_at>clock_timestamp() FOR UPDATE',
    [key, id],
  );
  if (!result.rowCount) throw denied();
}

export function guard(req: Request): void {
  const value = cookie(req);
  if (
    !value ||
    req.get('X-CSRF-Token') !== csrf(value) ||
    (req.method !== 'GET' && req.get('Origin') !== req.protocol + '://' + req.get('host'))
  ) {
    throw new HttpError(403, 'FORBIDDEN', 'Refresh the page and try again.');
  }
}

export function requireSession(pool: Pool): RequestHandler {
  return async (req, res, next) => {
    const session = await lookup(pool, digest(req));
    if (!session) throw denied();
    if (req.method !== 'GET' || req.get('X-CSRF-Token') !== undefined) guard(req);
    res.locals.ownerId = session.id;
    next();
  };
}

function reply(
  res: Response,
  value: string,
  user?: { id: string; email: string; outbox_key: string },
) {
  res.json({
    user: user ? { id: user.id, email: user.email, outboxKey: user.outbox_key } : null,
    csrf: csrf(value),
  });
}

export function sessions(app: Express, pool: Pool): void {
  app.get('/api/session', async (req, res) => {
    const value = cookie(req);
    if (value) return reply(res, value, await lookup(pool, digest(req)));
    // Pre-login nonce has no database record or task access.
    const nonce = randomBytes(32).toString('hex');
    res.cookie('__session', nonce, options(req));
    reply(res, nonce);
  });

  app.post('/api/session', limit(30), async (req, res) => {
    guard(req);
    const body: unknown = req.body;
    if (
      !validBody(body, ['idToken', 'remember']) ||
      typeof body.idToken !== 'string' ||
      !body.idToken ||
      body.idToken.length > 16384 ||
      typeof body.remember !== 'boolean'
    )
      invalid('Expected an ID token and remember choice.');
    const identity = await verifyIdentity(body.idToken).catch(() => {
      throw denied();
    });
    const age = Date.now() / 1000 - identity.authTime;
    if (!Number.isFinite(age) || age > 300 || age < -60) throw denied();
    const value = randomBytes(32).toString('hex');
    const seconds = body.remember ? 604800 : 43200;
    const user = await transaction(pool, async (client) => {
      const {
        rows: [owner],
      } = await client.query<{ id: string; email: string; outbox_key: string }>(
        `INSERT INTO owners(uid,email) VALUES($1,$2) ON CONFLICT(uid)
         DO UPDATE SET email=excluded.email RETURNING id,email,outbox_key`,
        [identity.uid, identity.email],
      );
      await client.query('DELETE FROM sessions WHERE digest=$1 OR expires_at<=now()', [
        digest(req),
      ]);
      await client.query(
        `INSERT INTO sessions(digest,owner_id,auth_time,expires_at)
         VALUES ($1,$2,$3,now()+make_interval(secs=>$4))`,
        [hash(value), owner.id, identity.authTime, seconds],
      );
      return owner;
    });
    res.cookie('__session', value, {
      ...options(req),
      ...(body.remember ? { maxAge: seconds * 1000 } : {}),
    });
    reply(res, value, user);
  });

  app.delete(['/api/session', '/api/session/all'], requireSession(pool), async (req, res) => {
    const id: string = res.locals.ownerId;
    await transaction(pool, async (client) => {
      await lockSession(client, id, digest(req));
      if (/\/all\/?$/i.test(req.path))
        await client.query('DELETE FROM sessions WHERE owner_id=$1', [id]);
      else await client.query('DELETE FROM sessions WHERE digest=$1', [digest(req)]);
    });
    res.clearCookie('__session', options(req));
    res.status(204).end();
  });
}
