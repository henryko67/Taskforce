import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { launch } from '../runtime.js';
import { account, client, login, type Session } from './auth.js';

let directory: string;
let app: Awaited<ReturnType<typeof launch>>;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'todo-limits-'));
  app = await launch({ directory });
}, 30000);

afterAll(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30000);

test.each([
  { operation: 'create', limit: 60, path: '/api/tasks', status: 201 },
  { operation: 'import', limit: 5, path: '/api/tasks/import', status: 200 },
])(
  '$operation attempts share an account limit across devices',
  async ({ operation, limit, path, status }) => {
    const user = await account();
    const first = await login(app.url, user);
    const second = await login(app.url, user);
    const other = await login(app.url);
    const task = { title: 'Sync notes', priority: 'low' };
    function attempt(session: Session) {
      const key = randomUUID();
      const body =
        operation === 'create'
          ? task
          : {
              tasks: [{ ...task, completed: false, sourceKey: randomUUID() }],
            };
      return () => client(session, key).post(path).send(body);
    }

    for (let i = 1; i < limit; i++) await attempt(first)().expect(status);
    // Two sessions compete for the final slot. The rejected write must be retryable.
    const attempts = [attempt(first), attempt(second)];
    const responses = await Promise.all(attempts.map((send) => send()));
    expect(responses.filter((response) => response.status === status)).toHaveLength(1);
    const rejected = responses.findIndex((response) => response.status === 429);
    expect(rejected).toBeGreaterThanOrEqual(0);
    expect(responses[rejected].body.code).toBe('RATE_LIMIT');
    const seconds = Number(responses[rejected].headers['retry-after']);
    expect(seconds).toBeGreaterThanOrEqual(1);
    expect(seconds).toBeLessThanOrEqual(60);
    expect((await client(first).get('/api/tasks').expect(200)).body).toHaveLength(limit);
    await attempt(other)().expect(status);

    await app.pool.query(
      "UPDATE task_rate_limits SET resets_at = now() - interval '1 second' WHERE owner_id=$1 AND operation=$2",
      [first.owner, operation],
    );
    await attempts[rejected]().expect(status);
    expect((await client(first).get('/api/tasks').expect(200)).body).toHaveLength(limit + 1);
  },
  30000,
);
