import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { launch } from '../runtime.js';
import { authenticate, client, login, type Session } from './auth.js';

let directory: string;
let app: Awaited<ReturnType<typeof launch>>;
let browser: Browser;
let page: Page;

const original = { title: 'Review agenda', priority: 'medium' };
const local = { title: 'Review revised agenda', priority: 'high', completed: true };
const remote = 'Discuss budget';

beforeAll(async () => {
  expect(process.env.FIREBASE_AUTH_EMULATOR_HOST).toBe('127.0.0.1:9099');
  directory = await mkdtemp(join(tmpdir(), 'taskforce-cache-migration-'));
  app = await launch({ directory });
  browser = await chromium.launch();
}, 30000);

afterAll(async () => {
  await browser?.close();
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30000);

beforeEach(async () => {
  page = await browser.newPage();
  page.setDefaultTimeout(10000);
  // Seed the old database on the real origin before React can open the new one.
  const fixture = app.url + '/migration-fixture';
  await page.route(fixture, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<main></main>' }),
  );
  await page.goto(fixture);
});
afterEach(async () => {
  await page.context().close();
});

// Reproduce the v1 packing independently of production code. The key stays in Chromium.
async function seed(session: Session, damaged = false) {
  const created = await client(session).post('/api/tasks').send(original).expect(201);
  await authenticate(page.context(), session);
  await page.evaluate(
    async ({ owner, local, damaged }) => {
      const { user } = await (await fetch('/api/session')).json();
      if (user?.id !== owner) throw new Error('Missing fixture session');
      const response = await fetch('/api/tasks');
      const tasks = await response.json();
      const base = tasks[0];
      const state = {
        revision: response.headers.get('X-Revision'),
        tasks,
        drafts: [
          { base, local: { ...base, ...local }, token: crypto.randomUUID(), deleting: false },
        ],
      };
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        'raw',
        Uint8Array.from((user.outboxKey as string).match(/../g)!, (pair) => parseInt(pair, 16)),
        'AES-GCM',
        false,
        ['encrypt'],
      );
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode('taskforce-cache:' + owner) },
        key,
        encoder.encode(JSON.stringify(state)),
      );
      if (damaged) new Uint8Array(ciphertext)[0] ^= 1;
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('taskforce-cache', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('accounts');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('accounts', 'readwrite');
          tx.objectStore('accounts').put({ iv, ciphertext }, owner);
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          db.close();
        };
      });
    },
    { owner: session.owner, local, damaged },
  );
  return created.body.id as string;
}

async function inspect(owner: string, id: string) {
  return page.evaluate(
    ({ owner, id }) =>
      new Promise<{
        version: number;
        legacy: string | null;
        encrypted: boolean;
        revision: boolean;
      }>((resolve, reject) => {
        const open = indexedDB.open('taskforce-cache');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(Array.from(db.objectStoreNames));
          const legacy = tx.objectStore('accounts').get(owner);
          const row = db.version >= 2 ? tx.objectStore('tasks').get([owner, id]) : null;
          const revision = db.version >= 2 ? tx.objectStore('revisions').get(owner) : null;
          tx.onabort = () => reject(tx.error);
          tx.oncomplete = () => {
            const entry = legacy.result;
            resolve({
              version: db.version,
              legacy: entry ? [...entry.iv, ...new Uint8Array(entry.ciphertext)].join(',') : null,
              encrypted: !!row?.result?.iv && row.result.ciphertext instanceof ArrayBuffer,
              revision: revision?.result !== undefined,
            });
          };
          db.close();
        };
      }),
    { owner, id },
  );
}

test('v1 upgrade preserves a conflicting draft until resolution and leaves the other owner untouched', async () => {
  const other = await login(app.url);
  const otherId = await seed(other);
  const before = await inspect(other.owner, otherId);
  expect(before.version).toBe(1);
  expect(before.legacy !== null).toBe(true);
  const session = await login(app.url);
  const id = await seed(session);
  await client(session)
    .patch('/api/tasks/' + id)
    .set('If-Match', '"1"')
    .send({ title: remote })
    .expect(200);

  await page.goto(app.url);
  const conflict = page.getByRole('region', { name: 'Conflict for ' + local.title });
  await conflict.getByText(remote, { exact: true }).waitFor();
  const upgraded = await inspect(session.owner, id);
  expect(upgraded.version).toBe(2);
  expect(upgraded.legacy === null).toBe(true);
  expect(upgraded.encrypted && upgraded.revision).toBe(true);

  // A second load must recover the draft from the new records alone.
  await page.reload();
  await conflict.getByText(local.title, { exact: true }).waitFor();
  await conflict.getByRole('button', { name: 'Keep mine' }).click();
  await page.getByText('(not synced)', { exact: true }).waitFor({ state: 'hidden' });
  await expect
    .poll(
      async () =>
        (
          await app.pool.query(
            'SELECT id, title, priority, completed, version FROM tasks WHERE owner_id=$1',
            [session.owner],
          )
        ).rows,
      { timeout: 10000 },
    )
    .toEqual([{ id, ...local, version: 3 }]);
  const untouched = await inspect(other.owner, otherId);
  expect(untouched.legacy === before.legacy).toBe(true);
  expect(untouched.encrypted || untouched.revision).toBe(false);
}, 30000);

test('a damaged v1 record survives migration failure and the app warns before any reset', async () => {
  const session = await login(app.url);
  const id = await seed(session, true);
  const before = await inspect(session.owner, id);
  expect(before.legacy !== null).toBe(true);
  await page.goto(app.url);
  await page.getByRole('alert').getByText('Local edit cache unavailable').waitFor();
  await page.getByRole('button', { name: 'Reset local cache' }).waitFor();
  expect(await page.getByRole('checkbox', { name: original.title }).isDisabled()).toBe(true);
  const after = await inspect(session.owner, id);
  expect(after.version).toBe(2);
  expect(after.legacy === before.legacy).toBe(true);
  expect(after.encrypted || after.revision).toBe(false);
}, 30000);
