import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { launch } from '../runtime.js';
import { account, client, login, type Session } from './auth.js';

let directory: string;
let app: Awaited<ReturnType<typeof launch>>;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'taskforce-limits-'));
  app = await launch({ directory });
}, 30000);

afterAll(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30000);

const task = { title: 'Sync notes', priority: 'low' };

function create(session: Session, key = randomUUID()) {
  return () => client(session, key).post('/api/tasks').send(task);
}

async function balance(owner: string) {
  const { rows } = await app.pool.query(
    'SELECT tokens::float8 AS tokens FROM task_create_buckets WHERE owner_id=$1',
    [owner],
  );
  return rows[0].tokens as number;
}

test('create starts with 20 tokens, preserves fractional refill and caps idle credit before debit', async () => {
  const session = await login(app.url);
  const { owner } = session;
  await create(session)().expect(201);
  expect(await balance(owner)).toBe(19);

  // Keep microseconds in PostgreSQL. Compare the persisted refill times instead
  // of assuming the request took a particular amount of wall-clock time.
  const {
    rows: [seed],
  } = await app.pool.query(
    `UPDATE task_create_buckets SET tokens=0.75, refilled_at=now()-interval '0.5 second'
     WHERE owner_id=$1 RETURNING refilled_at::text AS start`,
    [owner],
  );
  await create(session)().expect(201);
  const {
    rows: [refill],
  } = await app.pool.query(
    `SELECT tokens::float8 AS tokens,
       extract(epoch FROM refilled_at-$2::timestamptz)::float8 AS elapsed
     FROM task_create_buckets WHERE owner_id=$1`,
    [owner, seed.start],
  );
  expect(refill.elapsed).toBeGreaterThanOrEqual(0.5);
  expect(refill.tokens).toBeCloseTo(Math.min(20, 0.75 + refill.elapsed) - 1, 6);

  await app.pool.query(
    "UPDATE task_create_buckets SET refilled_at=now()-interval '1 hour' WHERE owner_id=$1",
    [owner],
  );
  await create(session)().expect(201);
  expect(await balance(owner)).toBe(19);
}, 30000);

test('two devices compete for the last create token and only the rejected write needs retrying', async () => {
  const user = await account();
  const first = await login(app.url, user);
  const second = await login(app.url, user);
  const other = await login(app.url);
  // A future watermark prevents clock jitter from adding credit, and must never move backwards.
  const {
    rows: [seed],
  } = await app.pool.query(
    `INSERT INTO task_create_buckets(owner_id,tokens,refilled_at)
     VALUES ($1,1.25,now()+interval '5 minutes') RETURNING refilled_at::text AS watermark`,
    [first.owner],
  );
  const attempts = [create(first), create(second)];
  const responses = await Promise.all(attempts.map((send) => send()));
  expect(responses.map((r) => r.status).sort()).toEqual([201, 429]);
  const rejected = responses.findIndex((r) => r.status === 429);
  expect(responses[rejected].body.code).toBe('RATE_LIMIT');
  expect(responses[rejected].headers['retry-after']).toBe('1');
  expect(await balance(first.owner)).toBe(0.25);
  await attempts[rejected]().expect('Retry-After', '1').expect(429);
  expect(await balance(first.owner)).toBe(0.25);
  const {
    rows: [bucket],
  } = await app.pool.query(
    'SELECT refilled_at::text AS watermark FROM task_create_buckets WHERE owner_id=$1',
    [first.owner],
  );
  expect(bucket.watermark).toBe(seed.watermark);
  expect((await client(first).get('/api/tasks').expect(200)).body).toHaveLength(1);
  await create(other)().expect(201);
  expect(await balance(other.owner)).toBe(19);

  await app.pool.query(
    "UPDATE task_create_buckets SET refilled_at=now()-interval '1 second' WHERE owner_id=$1",
    [first.owner],
  );
  await attempts[rejected]().expect(201);
  expect((await client(second).get('/api/tasks').expect(200)).body).toHaveLength(2);
}, 30000);

test('imports still share a five-attempt fixed window across devices', async () => {
  const user = await account();
  const first = await login(app.url, user);
  const second = await login(app.url, user);
  const other = await login(app.url);
  function attempt(session: Session) {
    const key = randomUUID();
    const body = { tasks: [{ ...task, completed: false, sourceKey: randomUUID() }] };
    return () => client(session, key).post('/api/tasks/import').send(body);
  }
  for (let i = 0; i < 4; i++) await attempt(first)().expect(200);
  const attempts = [attempt(first), attempt(second)];
  const responses = await Promise.all(attempts.map((send) => send()));
  expect(responses.map((r) => r.status).sort()).toEqual([200, 429]);
  const rejected = responses.findIndex((response) => response.status === 429);
  expect(responses[rejected].body.code).toBe('RATE_LIMIT');
  const seconds = Number(responses[rejected].headers['retry-after']);
  expect(seconds).toBeGreaterThanOrEqual(1);
  expect(seconds).toBeLessThanOrEqual(60);
  expect((await client(first).get('/api/tasks').expect(200)).body).toHaveLength(5);
  await attempt(other)().expect(200);

  await app.pool.query(
    "UPDATE task_rate_limits SET resets_at = now() - interval '1 second' WHERE owner_id=$1 AND operation='import'",
    [first.owner],
  );
  await attempts[rejected]().expect(200);
  expect((await client(first).get('/api/tasks').expect(200)).body).toHaveLength(6);
}, 30000);

test('upgrade charges active creation windows once and skips expired and import windows', async () => {
  const db = await app.pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('CREATE SCHEMA upgrade_fixture');
    await db.query('SET LOCAL search_path TO upgrade_fixture');
    async function apply(name: string) {
      await db.query(await readFile('backend/migrations/' + name + '.sql', 'utf8'));
    }
    for (const name of ['001_tasks', '002_private', '003_sync']) await apply(name);
    await db.query(`INSERT INTO owners(uid,email)
      SELECT label,label||'@example.test' FROM unnest(ARRAY['active','exhausted','expired','import']) AS label;
      INSERT INTO task_rate_limits(owner_id,operation,resets_at,attempts)
      SELECT id,CASE WHEN uid='import' THEN 'import' ELSE 'create' END,
      now()+CASE WHEN uid='expired' THEN interval '-1 minute' ELSE interval '1 minute' END,
      CASE WHEN uid='exhausted' THEN 30 ELSE 4 END FROM owners`);
    await apply('004_create_bucket');
    const result = await db.query(
      'SELECT uid,tokens::int FROM task_create_buckets JOIN owners ON owner_id=id ORDER BY uid',
    );
    expect(result.rows).toEqual([
      { uid: 'active', tokens: 16 },
      { uid: 'exhausted', tokens: 0 },
    ]);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
