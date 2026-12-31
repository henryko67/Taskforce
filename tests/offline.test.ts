import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { launch } from '../runtime.js';
import { account, authenticate, client, login, revokeWhileOffline, signBackIn } from './auth.js';

let app: Awaited<ReturnType<typeof launch>>;
let directory: string;
let browser: Browser;
let page: Page;
let title: string;

beforeAll(async () => {
  expect(process.env.FIREBASE_AUTH_EMULATOR_HOST).toBe('127.0.0.1:9099');
  directory = await mkdtemp(join(tmpdir(), 'taskforce-offline-'));
  app = await launch({ directory });
  browser = await chromium.launch();
}, 30000);

afterAll(async () => {
  await browser?.close();
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30000);

beforeEach(async () => {
  title = 'Read book ' + randomUUID().slice(0, 8);
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  page = await context.newPage();
});

afterEach(async () => {
  await page.context().close();
});

function button(name: string, tab = page) {
  return tab.getByRole('button', { name, exact: true });
}
function task(tab = page) {
  return tab.getByRole('checkbox', { name: title, exact: true });
}
function marker(tab = page) {
  return tab.getByText('(not synced)', { exact: true });
}
async function openAccount(user?: Awaited<ReturnType<typeof account>>) {
  const session = await login(app.url, user);
  await authenticate(page.context(), session);
  await page.goto(app.url);
  await page.getByText('No tasks yet', { exact: true }).waitFor();
  return session.owner;
}
async function add(name = title, tab = page) {
  await tab.getByRole('textbox', { name: 'Task title' }).fill(name);
  await tab.getByRole('combobox', { name: 'Priority', exact: true }).selectOption('high');
  await button('Add task', tab).click();
}
async function pending() {
  return page.evaluate(async (text) => {
    const name = 'taskforce-outbox';
    if (!(await indexedDB.databases()).some((db) => db.name === name)) return 0;
    const open = indexedDB.open(name);
    return new Promise<number>((resolve, reject) => {
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const read = db.transaction('pending').objectStore('pending').getAll();
        read.onerror = () => reject(read.error);
        read.onsuccess = () => {
          const serialized = JSON.stringify(read.result, (_, value) =>
            value instanceof ArrayBuffer || value instanceof Uint8Array
              ? new TextDecoder().decode(value)
              : value,
          );
          if (serialized.includes(text)) reject(new Error('Outbox exposes plaintext title'));
          else resolve(read.result.length);
        };
        db.close();
      };
    });
  }, title);
}
async function saved() {
  return (
    await app.pool.query('SELECT owner_id, priority, completed FROM tasks WHERE title=$1', [title])
  ).rows;
}
async function synced(owner: string, ...tabs: Page[]) {
  for (const tab of tabs) {
    await task(tab).waitFor();
    await marker(tab).waitFor({ state: 'hidden' });
    await expect.poll(() => task(tab).isEnabled(), { timeout: 10000 }).toBe(true);
    expect(await task(tab).count()).toBe(1);
  }
  await expect.poll(pending, { timeout: 10000 }).toBe(0);
  expect(await saved()).toEqual([{ owner_id: owner, priority: 'high', completed: false }]);
  const receipts = await app.pool.query('SELECT request_key FROM receipts WHERE owner_id=$1', [
    owner,
  ]);
  expect(receipts.rowCount).toBe(1);
}

test('two offline tabs share one encrypted pending create and reconcile it once on reconnect', async () => {
  const owner = await openAccount();
  const tab = await page.context().newPage();
  await tab.goto(app.url);
  await tab.getByText('No tasks yet', { exact: true }).waitFor();
  await page.context().setOffline(true);
  await add();
  for (const current of [page, tab]) {
    await marker(current).waitFor();
    expect(await task(current).isDisabled()).toBe(true);
    expect(await button('Actions for ' + title, current).isDisabled()).toBe(true);
  }
  expect(await pending()).toBe(1);
  expect(await saved()).toEqual([]);
  await page.context().setOffline(false);
  await synced(owner, page, tab);
}, 30000);

test('a committed POST with a lost response reconciles without duplicating the task', async () => {
  const owner = await openAccount();
  const keys: string[] = [];
  let committed = false;
  await page.route('**/api/tasks', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    keys.push(route.request().headers()['idempotency-key']);
    if (keys.length > 1) return route.continue();
    const response = await route.fetch();
    committed = response.status() === 201;
    await route.abort('failed');
  });
  await add();
  // A snapshot can acknowledge the receipt before a retry is necessary.
  await expect.poll(() => page.getByLabel('Task title').inputValue(), { timeout: 10000 }).toBe('');
  await synced(owner, page);
  expect(committed).toBe(true);
  expect(keys[0]).toBeTruthy();
  expect(new Set(keys).size).toBe(1);
}, 30000);

test('offline sign-out hides queued work and only its original owner can resume it', async () => {
  const user = await account();
  const owner = await openAccount(user);
  await page.context().setOffline(true);
  await add();
  await marker().waitFor();
  await button('Sign out').click();
  await button('Retry sign out').waitFor();
  expect(await task().count()).toBe(0);
  expect(await marker().count()).toBe(0);
  await page.context().setOffline(false);
  await button('Continue as guest').waitFor();
  expect(await pending()).toBe(1);
  await openAccount();
  expect(await task().count()).toBe(0);
  expect(await marker().count()).toBe(0);
  expect(await saved()).toEqual([]);
  expect(await pending()).toBe(1);
  await button('Sign out').click();
  await button('Continue as guest').waitFor();
  await authenticate(page.context(), await login(app.url, user));
  await page.goto(app.url);
  await synced(owner, page);
}, 30000);

test('guest creates stay local through reconnect and never enter the account queue', async () => {
  await page.goto(app.url);
  const requests: string[] = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.startsWith('/api/tasks')) requests.push(req.method());
  });
  await button('Continue as guest').click();
  await page.context().setOffline(true);
  await add();
  await task().waitFor();
  expect(await marker().count()).toBe(0);
  await task().click();
  await expect.poll(() => task().isChecked()).toBe(true);
  await page.context().setOffline(false);
  await page.reload();
  await button('Continue as guest').click();
  await task().waitFor();
  expect(await task().isChecked()).toBe(true);
  expect(await pending()).toBe(0);
  expect(requests).toEqual([]);
  expect(await saved()).toEqual([]);
}, 30000);

test('a validation rejection keeps the editable draft out of automatic retries', async () => {
  await openAccount();
  await page.route('**/api/tasks', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 400,
          json: { code: 'INVALID_REQUEST', message: 'Choose a valid priority.' },
        })
      : route.continue(),
  );
  await add();
  await page.getByText('Choose a valid priority.').waitFor();
  expect(await page.getByLabel('Task title').inputValue()).toBe(title);
  expect(await marker().count()).toBe(0);
  expect(await pending()).toBe(0);
  expect(await saved()).toEqual([]);
}, 30000);

test('an exhausted creation bucket refills and sync retries with the original key', async () => {
  const owner = await openAccount();
  // Keep the bucket empty until the first request, regardless of browser startup time.
  await app.pool.query(
    "INSERT INTO task_create_buckets(owner_id,tokens,refilled_at) VALUES ($1,0,now()+interval '1 hour')",
    [owner],
  );
  const keys: string[] = [];
  const statuses: number[] = [];
  await page.route('**/api/tasks', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    keys.push(route.request().headers()['idempotency-key']);
    const response = await route.fetch();
    statuses.push(response.status());
    if (keys.length === 1) {
      // Start the real refill clock before the client receives Retry-After.
      await app.pool.query('UPDATE task_create_buckets SET refilled_at=now() WHERE owner_id=$1', [
        owner,
      ]);
    }
    await route.fulfill({ response });
  });
  await page.context().setOffline(true);
  await add();
  await marker().waitFor();
  await page.context().setOffline(false);
  await synced(owner, page);
  expect(statuses).toEqual([429, 201]);
  expect(keys[0]).toBeTruthy();
  expect(new Set(keys).size).toBe(1);
}, 30000);

test('closing the last tab after offline sign-out cannot restore or drain the prior session', async () => {
  await openAccount();
  const context = page.context();
  await context.setOffline(true);
  await add();
  await marker().waitFor();
  await button('Sign out').click();
  await button('Retry sign out').waitFor();
  await page.close();
  await context.setOffline(false);

  let submissions = 0;
  page = await context.newPage();
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url() === app.url + '/api/tasks') submissions++;
  });
  await page.goto(app.url);
  await button('Continue as guest').waitFor();
  expect(await task().count()).toBe(0);
  expect(await marker().count()).toBe(0);
  const session = await page.request.get(app.url + '/api/session');
  expect((await session.json()).user === null).toBe(true);
  expect(await pending()).toBe(1);
  expect(submissions).toBe(0);
  expect(await saved()).toEqual([]);
}, 30000);

test('a rate limit pauses both queued creates across tabs before both drain', async () => {
  const owner = await openAccount();
  const context = page.context();
  const tab = await context.newPage();
  await tab.goto(app.url);
  await tab.getByText('No tasks yet', { exact: true }).waitFor();
  await context.setOffline(true);
  const second = title + ' again';
  await add();
  await marker(tab).waitFor();
  await add(second, tab);
  await marker(page).nth(1).waitFor();
  expect(await pending()).toBe(2);

  const attempts: number[] = [];
  await context.route('**/api/tasks', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    attempts.push(performance.now());
    return attempts.length === 1
      ? route.fulfill({
          status: 429,
          headers: { 'Retry-After': '1' },
          json: { code: 'RATE_LIMIT', message: 'Try again later.' },
        })
      : route.continue();
  });
  await context.setOffline(false);
  await expect.poll(pending, { timeout: 10000 }).toBe(0);
  expect(attempts.length).toBeGreaterThanOrEqual(3);
  expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(900);
  for (const current of [page, tab]) {
    await marker(current).first().waitFor({ state: 'hidden' });
    await task(current).waitFor();
    await current.getByRole('checkbox', { name: second, exact: true }).waitFor();
  }
  const result = await app.pool.query('SELECT title FROM tasks WHERE owner_id=$1', [owner]);
  expect(result.rows.map((row) => row.title).sort()).toEqual([title, second]);
}, 30000);

test('a corrupt queued task can be discarded without blocking a healthy create', async () => {
  const owner = await openAccount();
  await page.context().setOffline(true);
  await add(title + ' damaged');
  await marker().waitFor();
  // Damage only the first entry, before the healthy one is added.
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('taskforce-outbox');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('pending', 'readwrite');
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          const cursor = tx.objectStore('pending').openCursor();
          cursor.onsuccess = () => {
            if (!cursor.result) return tx.abort();
            cursor.result.update({ ...cursor.result.value, ciphertext: new ArrayBuffer(1) });
          };
          db.close();
        };
      }),
  );
  await add();
  await task().waitFor();
  expect(await pending()).toBe(2);
  await page.context().setOffline(false);
  await expect.poll(pending, { timeout: 10000 }).toBe(1);
  await expect.poll(() => task().isEnabled(), { timeout: 10000 }).toBe(true);
  expect(await saved()).toEqual([{ owner_id: owner, priority: 'high', completed: false }]);
  let confirmed = false;
  page.once('dialog', async (dialog) => {
    confirmed = dialog.type() === 'confirm';
    await dialog.accept();
  });
  await button('Discard').click();
  expect(confirmed).toBe(true);
  await synced(owner, page);
  expect(await button('Discard').count()).toBe(0);
}, 30000);

test('a transport failure before commit queues the submission and retries without an online event', async () => {
  const owner = await openAccount();
  const keys: string[] = [];
  await page.route('**/api/tasks', (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    keys.push(req.headers()['idempotency-key']);
    return keys.length === 1 ? route.abort('connectionreset') : route.continue();
  });
  await add();
  await marker().waitFor();
  await synced(owner, page);
  expect(keys.length).toBeGreaterThan(1);
  expect(keys[0]).toBeTruthy();
  expect(new Set(keys).size).toBe(1);
}, 30000);

test('an abandoned sign-out everywhere never revokes a newer session or its other devices', async () => {
  await openAccount();
  const context = page.context();
  const sibling = await context.newPage();
  await sibling.goto(app.url);
  await sibling.getByText('No tasks yet', { exact: true }).waitFor();
  await page.route('**/api/session/all', (route) =>
    route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } }),
  );
  await button('Sign out everywhere').click();
  await button('Retry sign out').waitFor();
  await button('Continue as guest', sibling).waitFor();
  await page.close();
  page = sibling;
  const next = await account();
  const independent = await login(app.url, next);
  await page.getByLabel('Email', { exact: true }).fill(next.email);
  await page.getByLabel('Password', { exact: true }).fill(next.password);
  await button('Sign in').click();
  await button('Sign out').waitFor();
  const reopened = await context.newPage();
  await reopened.goto(app.url);
  await button('Sign out', reopened).waitFor();
  const current = await reopened.request.get(app.url + '/api/session');
  expect((await current.json()).user?.id).toBe(independent.owner);
  await client(independent).get('/api/tasks').expect(200);
  expect(await button('Sign out', page).isVisible()).toBe(true);
}, 30000);

test.each(['original owner', 'different account'])(
  'remote sign-out preserves an encrypted offline create before login as %s',
  async (next) => {
    const user = await account();
    const owner = await openAccount(user);
    const other = await browser.newPage();
    try {
      await authenticate(other.context(), await login(app.url, user));
      await other.goto(app.url);
      await other.getByText('No tasks yet', { exact: true }).waitFor();
      await page.context().setOffline(true);
      await add();
      await marker().waitFor();
      expect(await pending()).toBe(1);
      await revokeWhileOffline(page, other);
      expect(await task().count()).toBe(0);
      expect(await pending()).toBe(1);
      expect(await saved()).toEqual([]);
      if (next === 'different account') {
        await signBackIn(page, await account());
        await page.getByText('No tasks yet', { exact: true }).waitFor();
        expect(await task().count()).toBe(0);
        expect(await marker().count()).toBe(0);
        expect(await pending()).toBe(1);
        expect(await saved()).toEqual([]);
        await button('Sign out').click();
        await button('Continue as guest').waitFor();
      }
      await signBackIn(page, user);
      await synced(owner, page);
    } finally {
      await other.context().close();
    }
  },
  30000,
);
