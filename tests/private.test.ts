import { once } from 'node:events';
import { createServer, createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { launch } from '../runtime.js';
import { account, client, exchange, login, type Session } from './auth.js';

let directory: string;
let app: Awaited<ReturnType<typeof launch>>;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'taskforce-private-'));
  app = await launch({ directory });
}, 30_000);

afterAll(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30_000);

const tasks = '/api/tasks';
const draft = { title: 'Private notes', priority: 'high' };
const imports = tasks + '/import';

test('unauthenticated clients cannot read, subscribe or write', async () => {
  await request(app.url).get(tasks).expect(401);
  await request(app.url).get('/api/events').expect(401);
  await request(app.url)
    .post(tasks)
    .set('Origin', app.url)
    .set('Idempotency-Key', randomUUID())
    .send(draft)
    .expect(401);
});

test('a Firebase account must be verified to establish a session', async () => {
  const user = await account(false);
  const response = await exchange(app.url, user.idToken);
  expect([401, 403]).toContain(response.status);
});

test('a foreign owner cannot read, modify, or delete a private task', async () => {
  const alice = await login(app.url);
  const bob = await login(app.url);
  const saved = await client(alice).post(tasks).send(draft).expect(201);
  const path = tasks + '/' + saved.body.id;
  await client(bob).get(tasks).expect(200, []);
  await client(bob).patch(path).set('If-Match', '"1"').send({ completed: true }).expect(404);
  await client(bob).delete(path).set('If-Match', '"1"').expect(404);
  await client(bob)
    .post(tasks)
    .send({ ...draft, ownerId: alice.owner })
    .expect(400);
  await client(alice)
    .get(tasks)
    .expect('Cache-Control', /no-store/)
    .expect(200, [saved.body]);
});

test('CSRF tokens are session-bound and a mismatched origin is rejected', async () => {
  const user = await account();
  const first = await login(app.url, user);
  const second = await login(app.url, user);
  await request(app.url)
    .post(tasks)
    .set('Origin', app.url)
    .set('Cookie', first.cookie)
    .set('Idempotency-Key', randomUUID())
    .send(draft)
    .expect(403);
  await client(first).post(tasks).set('X-CSRF-Token', second.csrf).send(draft).expect(403);
  await client(first).post(tasks).set('Origin', 'https://other.example').send(draft).expect(403);
  await client(first).get(tasks).expect(200, []);
});

test('remember me controls cookie persistence and expired sessions stop working', async () => {
  const user = await account();
  const temporary = await login(app.url, user);
  const persistent = await login(app.url, user, true);
  for (const { header } of [temporary, persistent]) {
    expect(/HttpOnly/i.test(header)).toBe(true);
    expect(/SameSite=Lax/i.test(header)).toBe(true);
  }
  expect(/Max-Age|Expires/i.test(temporary.header)).toBe(false);
  expect(/Max-Age|Expires/i.test(persistent.header)).toBe(true);
  await app.pool.query(
    "UPDATE sessions SET expires_at=now()-interval '1 second' WHERE owner_id=$1",
    [temporary.owner],
  );
  await client(temporary).get(tasks).expect(401);
  await client(persistent).get(tasks).expect(401);
});

test('normal logout revokes only its session and logout everywhere revokes all', async () => {
  const user = await account();
  const first = await login(app.url, user);
  const other = await login(app.url, user);
  await client(first).delete('/api/session').expect(204);
  await client(first).get(tasks).expect(401);
  await client(other).get(tasks).expect(200);
  const third = await login(app.url, user);
  await client(other).delete('/api/session/all').expect(204);
  await client(other).get(tasks).expect(401);
  await client(third).get(tasks).expect(401);
});

test('a repeated creation replays its receipt and rejects conflicting key reuse', async () => {
  const session = await login(app.url);
  const key = randomUUID();
  const first = await client(session, key).post(tasks).send(draft).expect(201);
  await client(session, key).post(tasks).send(draft).expect(201, first.body);
  await client(session, key)
    .post(tasks)
    .send({ ...draft, title: 'Another' })
    .expect(409);
  await client(session).get(tasks).expect(200, [first.body]);
});

test('concurrent import replays keep duplicate titles distinct without resurrecting deleted rows', async () => {
  const session = await login(app.url);
  const key = randomUUID();
  const batch = {
    tasks: [false, true].map((completed) => ({ ...draft, completed, sourceKey: randomUUID() })),
  };
  const send = () => client(session, key).post(imports).send(batch).expect(200, { imported: 2 });
  await Promise.all([send(), send()]);
  await client(session, key)
    .post(imports)
    .send({ tasks: batch.tasks.slice(1) })
    .expect(409);
  const { body } = await client(session).get(tasks).expect(200);
  expect(body).toHaveLength(2);
  expect(body).toEqual(
    expect.arrayContaining(
      batch.tasks.map(({ completed }) => expect.objectContaining({ ...draft, completed })),
    ),
  );
  expect(body[0].id).not.toBe(body[1].id);
  await client(session)
    .delete(tasks + '/' + body[0].id)
    .set('If-Match', '"1"')
    .expect(204);
  await send();
  await client(session).get(tasks).expect(200, [body[1]]);
});

test('one invalid guest task rejects the entire import', async () => {
  const session = await login(app.url);
  const item = { ...draft, completed: false, sourceKey: randomUUID() };
  await client(session)
    .post(imports)
    .send({ tasks: [item, { ...item, sourceKey: randomUUID(), title: '' }] })
    .expect(400);
  await client(session).get(tasks).expect(200, []);
});

async function* events(session: Session): AsyncGenerator<{ event: string; data: unknown }, void> {
  const response = await fetch(session.url + '/api/events', {
    headers: { Cookie: session.cookie },
    signal: AbortSignal.timeout(10000),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  if (!response.body) throw new Error('Missing stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('Stream closed unexpectedly');
      pending += decoder.decode(chunk.value, { stream: true });
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop() ?? '';
      for (const frame of frames) {
        const event = /^event: *(\S+)/m.exec(frame)?.[1];
        if (!event || event === 'heartbeat') continue;
        const data = /^data: *(.*)$/m.exec(frame)?.[1];
        yield { event, data: data ? (JSON.parse(data) as unknown) : null };
      }
    }
  } finally {
    await reader.cancel();
  }
}

test('SSE reports only the subscribed owner revision after commit', async () => {
  const alice = await login(app.url);
  const bob = await login(app.url);
  await client(bob).post(tasks).send(draft).expect(201);
  const stream = events(alice);
  try {
    expect((await stream.next()).value).toMatchObject({ event: 'ready' });
    await client(bob).post(tasks).send(draft).expect(201);
    await client(alice).post(tasks).send(draft).expect(201);
    const list = await client(alice).get(tasks).expect(200);
    const revision = list.headers['x-revision'];
    expect(revision).toBe('1');
    expect((await stream.next()).value).toMatchObject({ event: 'changed', data: { revision } });
    await client(alice).delete('/api/session').expect(204);
    expect((await stream.next()).value).toMatchObject({ event: 'logout' });
  } finally {
    await stream.return(undefined);
  }
}, 15000);

test('the listener binds only to IPv4 loopback and CSP limits SDK connections', async () => {
  expect(app.boundAddress).toBe('127.0.0.1');
  const page = await request(app.url).get('/').expect(200);
  const policy: string = page.headers['content-security-policy'];
  const directives = policy.split(';').map((rule) => rule.trim());
  expect(directives).toEqual(
    expect.arrayContaining([
      "connect-src 'self' http://127.0.0.1:9099",
      "script-src 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ]),
  );
});

test('identity only publishes browser configuration and rejects the old password proxy', async () => {
  const agent = request.agent(app.url);
  const config = await agent.get('/api/identity').expect(200);
  expect(Object.keys(config.body).sort()).toEqual(['apiKey', 'emulatorUrl', 'projectId']);
  expect(config.body.apiKey === 'demo-key').toBe(true);
  expect(config.body.projectId).toBe('demo-taskforce');
  expect(config.body.emulatorUrl).toBe('http://127.0.0.1:9099');
  const { body } = await agent.get('/api/session').expect(200);
  await agent
    .post('/api/identity')
    .set('Origin', app.url)
    .set('X-CSRF-Token', body.csrf)
    .send({ intent: 'register', email: randomUUID() + '@example.test', password: randomUUID() })
    .expect(404);
  await agent.get('/api/tasks').expect(401);
});

test('session exchange requires both the bootstrap CSRF token and same origin', async () => {
  const agent = request.agent(app.url);
  const { body } = await agent.get('/api/session').expect(200);
  const { idToken } = await account();
  const exchangeToken = () => agent.post('/api/session').send({ idToken, remember: false });
  await exchangeToken().set('Origin', app.url).expect(403);
  await exchangeToken()
    .set('Origin', 'https://other.example')
    .set('X-CSRF-Token', body.csrf)
    .expect(403);
  await agent.get('/api/tasks').expect(401);
});

test('invalid tokens cannot create sessions', async () => {
  await request(app.url).get('/api/config').expect(404);
  const response = await exchange(app.url, 'invalid');
  expect(response.status).toBe(401);
  expect(response.body.code).toBe('UNAUTHORIZED');
});

test('receipt reconciliation is bounded, owner-scoped and survives deletion', async () => {
  const owner = await login(app.url);
  const other = await login(app.url);
  const key = randomUUID();
  const created = await client(owner, key).post(tasks).send(draft).expect(201);
  await client(owner)
    .delete(tasks + '/' + created.body.id)
    .set('If-Match', '"1"')
    .expect(204);
  const check = await client(owner)
    .get(tasks)
    .set('X-Pending-Keys', [key, randomUUID()].join(','))
    .expect(200, []);
  expect(check.headers['x-confirmed-keys']).toBe(key);
  const foreign = await client(other).get(tasks).set('X-Pending-Keys', key).expect(200, []);
  expect(foreign.headers['x-confirmed-keys']).toBeUndefined();
  await client(owner).get(tasks).set('X-Pending-Keys', 'invalid').expect(400);
  await client(owner).get(tasks).set('X-Pending-Keys', Array(101).fill(key).join(',')).expect(400);
});

test('pre-versioning creation receipts still replay the original result after an edit', async () => {
  const session = await login(app.url);
  const key = randomUUID();
  const first = await client(session, key).post(tasks).send(draft).expect(201);
  expect(first.body.version).toBe(1);
  await app.pool.query(
    "UPDATE receipts SET result=result-'version' WHERE owner_id=$1 AND request_key=$2",
    [session.owner, key],
  );
  const edited = await client(session)
    .patch(tasks + '/' + first.body.id)
    .set('If-Match', '"1"')
    .send({ completed: true })
    .expect(200);
  await client(session, key).post(tasks).send(draft).expect(201, first.body);
  await client(session).get(tasks).expect(200, [edited.body]);
});

test('only the owner can reconcile a committed restore even after another deletion', async () => {
  const owner = await login(app.url);
  const other = await login(app.url);
  const key = randomUUID();
  const batch = { tasks: [{ ...draft, completed: true, sourceKey: key }] };
  const restore = () => client(owner, key).post(imports).send(batch).expect(200, { imported: 1 });
  const reconcile = (session: Session) =>
    client(session)
      .get(tasks)
      .set('X-Pending-Keys', key)
      .set('X-Restore-Keys', [randomUUID(), key].join(','))
      .expect(200);

  expect((await reconcile(owner)).headers['x-restored-keys']).toBeUndefined();
  await restore();
  const saved = await reconcile(owner);
  expect(saved.headers['x-restored-keys']).toBe(key);
  expect(saved.headers['x-confirmed-keys']).toBeUndefined();
  expect(saved.body).toHaveLength(1);
  expect(saved.body[0]).toMatchObject({ ...draft, completed: true, version: 1 });
  expect((await reconcile(other)).headers['x-restored-keys']).toBeUndefined();

  await client(owner)
    .delete(tasks + '/' + saved.body[0].id)
    .set('If-Match', '"1"')
    .expect(204);
  await restore();
  const deleted = await reconcile(owner);
  expect(deleted.headers['x-restored-keys']).toBe(key);
  expect(deleted.body).toEqual([]);
  await client(owner).get(tasks).set('X-Restore-Keys', 'invalid').expect(400);
  await client(owner).get(tasks).set('X-Restore-Keys', Array(101).fill(key).join(',')).expect(400);
});

test('the application port refuses IPv6 loopback on IPv6-capable hosts', async (context) => {
  // Establish a working control connection first. Only the control can skip.
  const control = createServer((socket) => socket.end());
  async function probe(port: number) {
    const socket = createConnection({ host: '::1', port });
    try {
      await once(socket, 'connect', { signal: AbortSignal.timeout(2000) });
    } finally {
      socket.destroy();
    }
  }
  try {
    control.listen(0, '::1');
    await once(control, 'listening');
    const address = control.address();
    if (!address || typeof address === 'string') throw new Error('Missing IPv6 control address');
    await probe(address.port);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT', 'ENETUNREACH'].includes(code))
      return context.skip('IPv6 loopback unavailable: ' + code);
    throw error;
  } finally {
    if (control.listening) control.close();
  }
  await expect(probe(Number(new URL(app.url).port))).rejects.toMatchObject({
    code: 'ECONNREFUSED',
  });
});
