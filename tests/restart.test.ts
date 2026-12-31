import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { account, client, login } from './auth.js';
import { expect, test } from 'vitest';
import { launch } from '../runtime.js';

test('a saved edit survives stopping Express and PostgreSQL and reopening the same cluster', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'taskforce-restart-'));
  try {
    const first = await launch({ directory });
    let user: Awaited<ReturnType<typeof account>>;
    let saved: unknown;
    try {
      user = await account();
      const session = await login(first.url, user);
      const created = await client(session)
        .post('/api/tasks')
        .send({ title: 'Archive invoices', priority: 'medium' })
        .expect(201);
      const updated = await client(session)
        .patch('/api/tasks/' + created.body.id)
        .set('If-Match', '"1"')
        .send({ completed: true, priority: 'high' })
        .expect(200);
      saved = updated.body;
      expect(saved).toMatchObject({
        ...created.body,
        version: 2,
        completed: true,
        priority: 'high',
      });
    } finally {
      await first.close();
    }

    const second = await launch({ directory });
    try {
      const list = await client(await login(second.url, user))
        .get('/api/tasks')
        .expect(200);
      expect(list.body).toStrictEqual([saved]);
    } finally {
      await second.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
