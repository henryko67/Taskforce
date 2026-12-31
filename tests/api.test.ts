import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client, login, type Session } from './auth.js';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { launch } from '../runtime.js';

let session: Session;
let directory: string;
let app: Awaited<ReturnType<typeof launch>>;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'taskforce-api-'));
  app = await launch({ directory });
  session = await login(app.url);
}, 30_000);

afterAll(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30_000);

beforeEach(async () => {
  // This suite owns the temporary cluster launched above.
  await app.pool.query('TRUNCATE tasks');
});

const tasks = '/api/tasks';
const original = {
  id: '00000000-0000-4000-8000-000000000003',
  title: 'Read book',
  version: 1,
  priority: 'low',
  completed: false,
  createdAt: '2026-01-01T00:00:00.000Z',
};
const path = tasks + '/' + original.id;

async function seed(task = original) {
  await app.pool.query(
    'INSERT INTO tasks (id, title, priority, completed, created_at, owner_id) VALUES ($1, $2, $3, $4, $5, $6)',
    [task.id, task.title, task.priority, task.completed, task.createdAt, session.owner],
  );
}

test('GET returns an empty array when there are no tasks', async () => {
  await client(session).get(tasks).expect(200, []);
});

test('GET orders by newest first and descending ID for identical timestamps', async () => {
  const first = {
    ...original,
    id: '00000000-0000-4000-8000-000000000001',
    title: 'First tie',
    createdAt: '2026-01-02T00:00:00.000Z',
  };
  const second = { ...first, id: '00000000-0000-4000-8000-000000000002', title: 'Second tie' };
  await seed();
  await seed(first);
  await seed(second);
  await client(session).get(tasks).expect(200, [second, first, original]);
});

test('PATCH rejects a malformed UUID', async () => {
  const response = await client(session)
    .patch(tasks + '/malformed')
    .set('If-Match', '"1"')
    .send({ completed: true })
    .expect(400);
  expect(response.body).toMatchObject({ code: 'INVALID_REQUEST' });
});

test('PATCH returns 404 for a valid UUID without a matching task', async () => {
  const response = await client(session)
    .patch(path)
    .set('If-Match', '"1"')
    .send({ completed: true })
    .expect(404);
  expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
});

test('PATCH rejects an empty body or empty object without changing the task', async () => {
  await seed();
  const absent = await client(session).patch(path).set('If-Match', '"1"').expect(400);
  const empty = await client(session).patch(path).set('If-Match', '"1"').send({}).expect(400);
  expect(absent.body).toMatchObject({ code: 'INVALID_REQUEST' });
  expect(empty.body).toMatchObject({ code: 'INVALID_REQUEST' });
  await client(session).get(tasks).expect(200, [original]);
});

test('PATCH completes and reopens a task while preserving all other fields', async () => {
  await seed();
  let version = original.version;
  for (const completed of [true, false]) {
    const expected = { ...original, completed, version: version + 1 };
    await client(session)
      .patch(path)
      .set('If-Match', JSON.stringify(String(version)))
      .send({ completed })
      .expect(200, expected);
    version = expected.version;
    await client(session).get(tasks).expect(200, [expected]);
  }
});

test('POST rejects a SQL-like title and leaves existing data intact', async () => {
  await seed();
  const response = await client(session)
    .post(tasks)
    .send({ title: "O'Brien'; SELECT 1; --", priority: 'medium' })
    .expect(400);
  expect(response.body).toMatchObject({ code: 'INVALID_REQUEST', field: 'title' });
  await client(session).get(tasks).expect(200, [original]);
});

test('a version is required on edits and deletions', async () => {
  await seed();
  const edit = await client(session).patch(path).send({ completed: true }).expect(428);
  const remove = await client(session).delete(path).expect(428);
  for (const response of [edit, remove]) expect(response.body.code).toBe('PRECONDITION_REQUIRED');
  await client(session).get(tasks).expect(200, [original]);
});

test.each(['*', '1', '"0"', '"01"', 'W/"1"', '"1","2"', '"2147483648"'])(
  'If-Match rejects %s without changing a task',
  async (tag) => {
    await seed();
    await client(session).patch(path).set('If-Match', tag).send({ completed: true }).expect(400);
    await client(session).delete(path).set('If-Match', tag).expect(400);
    await client(session).get(tasks).expect(200, [original]);
  },
);

test('concurrent edits based on one version commit once and reject stale deletion', async () => {
  await seed();
  const before = await client(session).get(tasks).expect(200);
  const changes = [{ title: 'Read chapter' }, { priority: 'high' }];
  const responses = await Promise.all(
    changes.map((body) => client(session).patch(path).set('If-Match', '"1"').send(body)),
  );
  expect(responses.map((response) => response.status).sort()).toEqual([200, 412]);
  const winner = responses.findIndex((response) => response.status === 200);
  const saved = { ...original, ...changes[winner], version: 2 };
  expect(responses[winner].body).toEqual(saved);
  expect(responses[1 - winner].body.code).toBe('PRECONDITION_FAILED');
  const stale = await client(session).delete(path).set('If-Match', '"1"').expect(412);
  expect(stale.body.code).toBe('PRECONDITION_FAILED');
  const after = await client(session).get(tasks).expect(200, [saved]);
  expect(BigInt(after.headers['x-revision'])).toBe(BigInt(before.headers['x-revision']) + 1n);
  await client(session).delete(path).set('If-Match', '"2"').expect(204);
  await client(session).patch(path).set('If-Match', '"2"').send({ completed: true }).expect(404);
});
