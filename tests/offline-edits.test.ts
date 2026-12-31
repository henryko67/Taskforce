import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { launch } from '../runtime.js';
import {
  account,
  authenticate,
  client,
  login,
  revokeWhileOffline,
  signBackIn,
  type Session,
} from './auth.js';

let app: Awaited<ReturnType<typeof launch>>;
let browser: Browser;
let page: Page;
let user: Awaited<ReturnType<typeof account>>;
let session: Session;
let id: string;

const original = { title: 'Read proposal', priority: 'medium', completed: false, version: 1 };
const remote = { title: 'Review budget', priority: 'high', completed: false, version: 2 };
const local = { title: 'Study notes', priority: 'low' };

beforeAll(async () => {
  expect(process.env.FIREBASE_AUTH_EMULATOR_HOST).toBe('127.0.0.1:9099');
  browser = await chromium.launch();
}, 30000);

afterAll(async () => {
  await browser?.close();
}, 30000);

function button(name: string, tab = page) {
  return tab.getByRole('button', { name, exact: true });
}
function checkbox(name = original.title, tab = page) {
  return tab.getByRole('checkbox', { name, exact: true });
}
function marker() {
  return page.getByText('(not synced)', { exact: true });
}
function conflict() {
  return page.getByRole('region', { name: /^Conflict for / });
}
async function device(identity: Session) {
  const tab = await (await browser.newContext()).newPage();
  tab.setDefaultTimeout(10000);
  await authenticate(tab.context(), identity);
  await tab.goto(app.url);
  await checkbox(original.title, tab).waitFor();
  return tab;
}
async function saved() {
  const { rows } = await app.pool.query(
    'SELECT id, title, priority, completed, version FROM tasks WHERE owner_id=$1',
    [session.owner],
  );
  return rows;
}

beforeEach(async ({ onTestFinished }) => {
  // Each scenario gets its own real session limiter and disposable database.
  const directory = await mkdtemp(join(tmpdir(), 'taskforce-offline-edits-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  app = await launch({ directory });
  const server = app;
  onTestFinished(() => server.close());
  user = await account();
  session = await login(app.url, user);
  const created = await client(session)
    .post('/api/tasks')
    .send({ title: original.title, priority: original.priority })
    .expect(201);
  id = created.body.id;
  page = await device(session);
  await page.context().setOffline(true);
  await page
    .getByText(/^Offline\b/i)
    .first()
    .waitFor();
  await checkbox().waitFor();
}, 30000);

afterEach(async () => {
  await Promise.all(browser.contexts().map((context) => context.close()));
});

async function edit(tab: Page, from: string, to: { title: string; priority: string }) {
  await button('Actions for ' + from, tab).click();
  await button('Edit', tab).click();
  await tab.getByLabel('Edit title').fill(to.title);
  await tab.getByLabel('Edit priority').selectOption(to.priority);
  await button('Save', tab).click();
  await tab.getByRole('dialog').waitFor({ state: 'hidden' });
  await checkbox(to.title, tab).waitFor();
  // A second browser can render its draft before PostgreSQL accepts it.
  if (tab !== page) {
    await expect
      .poll(saved, { timeout: 10000 })
      .toEqual([
        expect.objectContaining({ id, title: to.title, priority: to.priority, version: 2 }),
      ]);
  }
}
async function remove(tab: Page) {
  await button('Actions for ' + original.title, tab).click();
  await button('Delete', tab).click();
}
async function online() {
  await page.context().setOffline(false);
  await page
    .getByText(/^Offline\b/i)
    .first()
    .waitFor({ state: 'hidden' });
}
async function resolved() {
  await marker().waitFor({ state: 'hidden' });
  await conflict().waitFor({ state: 'hidden' });
}

test('multiple offline edits and completion sync as one conditional update', async () => {
  await edit(page, original.title, remote);
  await marker().waitFor();
  await checkbox(remote.title).click();
  await expect.poll(() => checkbox(remote.title).isChecked()).toBe(true);
  await edit(page, remote.title, local);
  expect(await checkbox(local.title).isChecked()).toBe(true);
  expect(await saved()).toEqual([{ id, ...original }]);
  const versions: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PATCH') versions.push(req.headers()['if-match']);
  });
  await online();
  await expect
    .poll(saved, { timeout: 10000 })
    .toEqual([{ id, ...local, completed: true, version: 2 }]);
  await resolved();
  expect(versions).toEqual(['"1"']);
  await page.reload();
  await checkbox(local.title).waitFor();
  expect(await checkbox(local.title).isChecked()).toBe(true);
}, 30000);

test.each(['Keep mine', 'Use server'])(
  'disjoint changes on two devices require an explicit choice: %s',
  async (choice) => {
    await checkbox().click();
    await marker().waitFor();
    const other = await device(await login(app.url, user));
    await edit(other, original.title, remote);
    await online();
    await conflict().waitFor();
    const details = await conflict().innerText();
    expect(details).toContain(original.title);
    expect(details).toContain(remote.title);
    expect(details).toMatch(/completed/i);
    expect(details).toMatch(/active/i);
    expect(await saved()).toEqual([{ id, ...remote }]);
    await button(choice).click();
    await resolved();
    const winner = choice === 'Keep mine' ? { ...original, completed: true, version: 3 } : remote;
    await expect.poll(saved, { timeout: 10000 }).toEqual([{ id, ...winner }]);
    for (const tab of [page, other]) {
      await checkbox(winner.title, tab).waitFor();
      await expect.poll(() => checkbox(winner.title, tab).isChecked()).toBe(winner.completed);
      expect(await tab.getByRole('checkbox').count()).toBe(1);
    }
  },
  30000,
);

test('an offline delete requires confirmation after another device edits the same task', async () => {
  await remove(page);
  await page.getByText('Deletion pending', { exact: true }).waitFor();
  const other = await device(await login(app.url, user));
  await edit(other, original.title, remote);
  await online();
  await conflict().waitFor();
  expect(await conflict().innerText()).toMatch(/deleted/i);
  expect(await saved()).toEqual([{ id, ...remote }]);
  await button('Keep mine').click();
  await resolved();
  await expect.poll(saved, { timeout: 10000 }).toEqual([]);
  for (const tab of [page, other]) await tab.getByText('No tasks yet', { exact: true }).waitFor();
}, 30000);

test('keeping an offline edit after remote deletion restores it under a fresh ID', async () => {
  await edit(page, original.title, local);
  await marker().waitFor();
  const other = await device(await login(app.url, user));
  await remove(other);
  await other.getByText('No tasks yet', { exact: true }).waitFor();
  await expect.poll(saved, { timeout: 10000 }).toEqual([]);
  await online();
  await conflict().waitFor();
  expect(await conflict().innerText()).toMatch(/deleted/i);
  expect(await saved()).toEqual([]);
  await button('Keep mine').click();
  await resolved();
  await checkbox(local.title, other).waitFor();
  const rows = await saved();
  expect(rows).toEqual([{ id: expect.any(String), ...local, completed: false, version: 1 }]);
  expect(rows[0].id).not.toBe(id);
}, 30000);

test('losing a committed PATCH response does not cause a false conflict or second update', async () => {
  await edit(page, original.title, local);
  await marker().waitFor();
  let committed = false;
  await page.route(
    '**/api/tasks/' + id,
    async (route) => {
      const response = await route.fetch();
      committed = response.status() === 200;
      await route.abort('failed');
    },
    { times: 1 },
  );
  await online();
  await expect.poll(() => committed, { timeout: 10000 }).toBe(true);
  await resolved();
  await checkbox(local.title).waitFor();
  expect(await saved()).toEqual([{ id, ...local, completed: false, version: 2 }]);
  await page.reload();
  await checkbox(local.title).waitFor();
  expect(await conflict().count()).toBe(0);
  expect(await marker().count()).toBe(0);
}, 30000);

test('offline edits and cached account tasks stay hidden from the next user', async () => {
  await edit(page, original.title, local);
  await marker().waitFor();
  await button('Sign out').click();
  await button('Retry sign out').waitFor();
  await page.context().setOffline(false);
  await button('Continue as guest').waitFor();
  await authenticate(page.context(), await login(app.url));
  await page.reload();
  await page.getByText('No tasks yet', { exact: true }).waitFor();
  await page.context().setOffline(true);
  await page
    .getByText(/^Offline\b/i)
    .first()
    .waitFor();
  expect(await page.getByRole('checkbox').count()).toBe(0);
  expect(await marker().count()).toBe(0);
  expect(await saved()).toEqual([{ id, ...original }]);
  await online();
  await button('Sign out').click();
  await button('Continue as guest').waitFor();
  await authenticate(page.context(), await login(app.url, user));
  await page.reload();
  await expect
    .poll(saved, { timeout: 10000 })
    .toEqual([{ id, ...local, completed: false, version: 2 }]);
  await checkbox(local.title).waitFor();
  await resolved();
}, 30000);

test('deletion replaces a queued edit and uses the original task version', async () => {
  await checkbox().click();
  await marker().waitFor();
  await remove(page);
  await page.getByText('Deletion pending', { exact: true }).waitFor();
  expect(await checkbox().isDisabled()).toBe(true);
  expect(await saved()).toEqual([{ id, ...original }]);
  const writes: string[] = [];
  page.on('request', (request) => {
    if (
      ['PATCH', 'DELETE'].includes(request.method()) &&
      request.url() === app.url + '/api/tasks/' + id
    )
      writes.push(request.method() + ' ' + request.headers()['if-match']);
  });
  await online();
  await page.getByText('No tasks yet', { exact: true }).waitFor();
  expect(writes).toEqual(['DELETE "1"']);
  expect(await saved()).toEqual([]);
}, 30000);

test('another write after Keep mine requires reviewing the newer server version', async () => {
  await edit(page, original.title, local);
  await marker().waitFor();
  const other = await device(await login(app.url, user));
  await edit(other, original.title, remote);
  await online();
  await conflict().getByText(remote.title, { exact: true }).waitFor();

  // Hold the outgoing resolution until the third writer commits, guaranteeing
  // that the server version changes between review and conditional update.
  const third = await login(app.url, user);
  const newest = { ...remote, title: 'Revised budget', version: 3 };
  const path = '/api/tasks/' + id;
  await page.route(
    app.url + path,
    async (route) => {
      await client(third)
        .patch(path)
        .set('If-Match', '"2"')
        .send({ title: newest.title })
        .expect(200);
      await route.continue();
    },
    { times: 1 },
  );
  const response = page.waitForResponse(
    (r) => r.url() === app.url + path && r.request().method() === 'PATCH',
  );
  await button('Keep mine').click();
  const stale = await response;
  expect(stale.request().headers()['if-match']).toBe('"2"');
  expect(stale.status()).toBe(412);
  await conflict().getByText(newest.title, { exact: true }).waitFor();
  expect(await conflict().innerText()).toContain(local.title);
  expect(await saved()).toEqual([{ id, ...newest }]);
  await button('Use server').click();
  await resolved();
  await checkbox(newest.title).waitFor();
  expect(await saved()).toEqual([{ id, ...newest }]);
}, 30000);

test('matching edits on two devices converge without another write or a conflict', async () => {
  await edit(page, original.title, remote);
  await marker().waitFor();
  const other = await device(await login(app.url, user));
  await edit(other, original.title, remote);
  let writes = 0;
  page.on('request', (req) => {
    if (req.method() === 'PATCH') writes++;
  });
  await online();
  await resolved();
  await checkbox(remote.title).waitFor();
  expect(writes).toBe(0);
  expect(await saved()).toEqual([{ id, ...remote }]);
}, 30000);

test('competing priority-only edits show both priorities and preserve the chosen value', async () => {
  await edit(page, original.title, { title: original.title, priority: 'low' });
  await marker().waitFor();
  const other = await device(await login(app.url, user));
  await edit(other, original.title, { title: original.title, priority: 'high' });
  await online();
  await conflict().waitFor();
  const details = await conflict().innerText();
  expect(details).toMatch(/\blow\b/i);
  expect(details).toMatch(/\bhigh\b/i);
  expect(await saved()).toEqual([{ id, ...original, priority: 'high', version: 2 }]);
  await button('Keep mine').click();
  await expect
    .poll(saved, { timeout: 10000 })
    .toEqual([{ id, ...original, priority: 'low', version: 3 }]);
  await resolved();
  for (const tab of [page, other]) {
    await tab
      .getByRole('listitem')
      .filter({ has: checkbox(original.title, tab) })
      .getByText(/^low$/i)
      .waitFor();
  }
}, 30000);

const otherTitle = 'Order pencils';

async function twoCachedTasks(offline: boolean) {
  const other = await client(session)
    .post('/api/tasks')
    .send({ title: otherTitle, priority: 'low' })
    .expect(201);
  await online();
  await checkbox(otherTitle).waitFor();
  if (offline) {
    await page.context().setOffline(true);
    await page
      .getByText(/^Offline\b/i)
      .first()
      .waitFor();
    await checkbox(otherTitle).waitFor();
  }
  return other.body.id as string;
}

type StoredTask = { iv: number[]; ciphertext: number[] };
async function cachedTasks() {
  return page.evaluate(
    ({ owner, titles }) =>
      new Promise<Record<string, StoredTask>>((resolve, reject) => {
        const open = indexedDB.open('taskforce-cache');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (db.version !== 2 || !db.objectStoreNames.contains('tasks')) {
            db.close();
            return reject(new Error('Missing per-task cache'));
          }
          const tx = db.transaction('tasks');
          const read = tx.objectStore('tasks').openCursor();
          const records: Record<string, StoredTask> = {};
          tx.onabort = () => reject(tx.error);
          tx.oncomplete = () => resolve(records);
          read.onsuccess = () => {
            const cursor = read.result;
            if (!cursor) return;
            const { key, value } = cursor;
            const { iv, ciphertext } = value;
            if (
              !Array.isArray(key) ||
              key.length !== 2 ||
              key[0] !== owner ||
              typeof key[1] !== 'string' ||
              Object.keys(value).sort().join(',') !== 'ciphertext,iv' ||
              !(iv instanceof Uint8Array) ||
              !(ciphertext instanceof ArrayBuffer) ||
              !ciphertext.byteLength
            )
              return reject(new Error('Unexpected task cache key or envelope'));
            const text = new TextDecoder().decode(ciphertext);
            if (titles.some((title) => text.includes(title)))
              return reject(new Error('Cache exposes a plaintext task title'));
            records[key[1]] = {
              iv: Array.from(iv),
              ciphertext: Array.from(new Uint8Array(ciphertext)),
            };
            cursor.continue();
          };
          db.close();
        };
      }),
    { owner: session.owner, titles: [original.title, otherTitle, local.title, remote.title] },
  );
}

test.each(['online', 'offline'])(
  '%s edits rewrite only the changed encrypted task and deletion removes its record',
  async (mode) => {
    const other = await twoCachedTasks(mode === 'offline');
    const initial = await cachedTasks();
    const ids = [id, other].sort();
    expect(Object.keys(initial).sort()).toEqual(ids);
    let previous = initial[id];
    for (const [from, to] of [
      [original.title, remote],
      [remote.title, local],
    ] as const) {
      await edit(page, from, to);
      if (mode === 'online') await resolved();
      else await marker().waitFor();
      const current = await cachedTasks();
      expect(Object.keys(current).sort()).toEqual(ids);
      expect(current[other]).toEqual(initial[other]);
      expect(current[id].iv).not.toEqual(previous.iv);
      expect(current[id].ciphertext).not.toEqual(previous.ciphertext);
      previous = current[id];
    }
    if (mode === 'offline') await online();
    await resolved();
    await expect
      .poll(saved, { timeout: 10000 })
      .toContainEqual(expect.objectContaining({ id, ...local }));
    const synced = await cachedTasks();
    expect(Object.keys(synced).sort()).toEqual(ids);
    expect(synced[other]).toEqual(initial[other]);
    if (mode === 'offline') {
      await page.context().setOffline(true);
      await page
        .getByText(/^Offline\b/i)
        .first()
        .waitFor();
    }
    await button('Actions for ' + local.title).click();
    await button('Delete').click();
    if (mode === 'offline') {
      await page.getByText('Deletion pending', { exact: true }).waitFor();
      expect(Object.keys(await cachedTasks()).sort()).toEqual(ids);
      await online();
    }
    await expect
      .poll(saved, { timeout: 10000 })
      .toEqual([expect.objectContaining({ id: other, title: otherTitle })]);
    await expect.poll(cachedTasks, { timeout: 10000 }).toEqual({ [other]: initial[other] });
  },
  30000,
);

async function damageCache(swapWith?: string) {
  await page.evaluate(
    ({ owner, first, second }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('taskforce-cache');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('tasks', 'readwrite');
          tx.onabort = () => reject(tx.error);
          tx.oncomplete = () => resolve();
          const store = tx.objectStore('tasks');
          const read = store.get([owner, first]);
          read.onsuccess = () => {
            if (!read.result?.ciphertext) return tx.abort();
            if (!second) {
              store.put({ ...read.result, ciphertext: new ArrayBuffer(1) }, [owner, first]);
              return;
            }
            // Swap intact envelopes so a mismatch cannot be explained by a broken IV.
            const other = store.get([owner, second]);
            other.onsuccess = () => {
              if (!other.result?.ciphertext) return tx.abort();
              store.put(other.result, [owner, first]);
              store.put(read.result, [owner, second]);
            };
          };
          db.close();
        };
      }),
    { owner: session.owner, first: id, second: swapWith },
  );
}

test('swapping encrypted envelopes across task IDs surfaces a cache error', async () => {
  const other = await twoCachedTasks(true);
  await damageCache(other);
  await online();
  await button('Reset local cache').waitFor();
  await checkbox().waitFor();
  await checkbox(otherTitle).waitFor();
  expect(await saved()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id, ...original }),
      expect.objectContaining({ id: other, title: otherTitle }),
    ]),
  );
}, 30000);

test('a damaged encrypted cache leaves the server list readable until a confirmed reset', async () => {
  await damageCache();
  // Changing the server title distinguishes fresh data from the old in-memory view.
  await client(session)
    .patch('/api/tasks/' + id)
    .set('If-Match', '"1"')
    .send({ title: remote.title, priority: remote.priority })
    .expect(200);
  await online();
  const reset = button('Reset local cache');
  await reset.waitFor();
  await checkbox(remote.title).waitFor();
  let confirmed = false;
  page.once('dialog', async (dialog) => {
    confirmed = dialog.type() === 'confirm';
    await dialog.accept();
  });
  await reset.click();
  await reset.waitFor({ state: 'hidden' });
  expect(confirmed).toBe(true);
  await checkbox(remote.title).waitFor();
  await page.reload();
  await checkbox(remote.title).waitFor();
  expect(await reset.count()).toBe(0);
  expect(await saved()).toEqual([{ id, ...remote }]);
}, 30000);

async function deletedWhileOffline() {
  await edit(page, original.title, local);
  await marker().waitFor();
  await client(session)
    .delete('/api/tasks/' + id)
    .set('If-Match', '"1"')
    .expect(204);
  await online();
  await conflict().waitFor();
}

test('losing a restore response reconciles the source key without displaying duplicate rows', async () => {
  await deletedWhileOffline();
  let key = '';
  let committed = false;
  await page.route(
    '**/api/tasks/import',
    async (route) => {
      key = route.request().postDataJSON().tasks[0].sourceKey;
      const response = await route.fetch();
      committed = response.status() === 200;
      await route.abort('failed');
    },
    { times: 1 },
  );
  // Observe the rendered rows throughout reconciliation, not just after reload.
  await page.evaluate((name) => {
    const observer = new MutationObserver(() => {
      if (document.querySelectorAll('input[type="checkbox"][aria-label="' + name + '"]').length > 1)
        document.body.dataset.duplicate = 'yes';
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-label'],
    });
  }, local.title);
  const receipt = page.waitForResponse(
    (response) =>
      response.url() === app.url + '/api/tasks' &&
      response.request().method() === 'GET' &&
      Boolean(key) &&
      !!response.headers()['x-restored-keys']?.split(',').includes(key),
  );
  await button('Keep mine').click();
  const snapshot = await receipt;
  expect(snapshot.request().headers()['x-restore-keys']?.split(',').includes(key)).toBe(true);
  await resolved();
  await checkbox(local.title).waitFor();
  expect(committed).toBe(true);
  expect(await page.locator('body').getAttribute('data-duplicate')).toBeNull();
  const rows = await saved();
  expect(rows).toEqual([{ id: expect.any(String), ...local, completed: false, version: 1 }]);
  expect(rows[0].id).not.toBe(id);
  await page.reload();
  await checkbox(local.title).waitFor();
  expect(await marker().count()).toBe(0);
  expect(await saved()).toEqual(rows);
}, 30000);

test('a rate-limited restore does not delay an unrelated edit in a sibling tab', async () => {
  const siblingTitle = 'Book venue';
  const created = await client(session)
    .post('/api/tasks')
    .send({ title: siblingTitle, priority: 'low' })
    .expect(201);
  await deletedWhileOffline();
  const context = page.context();
  let imports = 0;
  await context.route('**/api/tasks/import', (route) => {
    imports++;
    return route.fulfill({
      status: 429,
      headers: { 'Retry-After': '60' },
      json: { code: 'RATE_LIMIT', message: 'Try again later.' },
    });
  });
  const throttled = page.waitForResponse(
    (response) => response.url() === app.url + '/api/tasks/import' && response.status() === 429,
  );
  await button('Keep mine').click();
  await throttled;
  const sibling = await context.newPage();
  await sibling.goto(app.url);
  await checkbox(siblingTitle, sibling).click();
  await expect.poll(saved, { timeout: 10000 }).toEqual([
    {
      id: created.body.id,
      title: siblingTitle,
      priority: 'low',
      completed: true,
      version: 2,
    },
  ]);
  await checkbox(local.title, sibling).waitFor();
  await sibling
    .getByRole('listitem')
    .filter({ has: checkbox(local.title, sibling) })
    .getByText('(not synced)', { exact: true })
    .waitFor();
  expect(imports).toBe(1);
}, 30000);

test.each(['edit', 'delete'])(
  'remote sign-out defers an offline %s until owner reauthentication',
  async (action) => {
    const other = await device(await login(app.url, user));
    if (action === 'edit') {
      await edit(page, original.title, local);
      await marker().waitFor();
    } else {
      await remove(page);
      await page.getByText('Deletion pending', { exact: true }).waitFor();
    }
    await revokeWhileOffline(page, other);
    expect(await saved()).toEqual([{ id, ...original }]);
    expect(await marker().count()).toBe(0);
    await signBackIn(page, user);
    if (action === 'edit') {
      await checkbox(local.title).waitFor();
      await resolved();
      await expect.poll(saved).toEqual([{ id, ...local, completed: false, version: 2 }]);
    } else {
      await page.getByText('No tasks yet', { exact: true }).waitFor();
      await expect.poll(saved).toEqual([]);
    }
  },
  30000,
);

test('an offline edit conflicting with a newer version still requires review after remote sign-out', async () => {
  await edit(page, original.title, local);
  await marker().waitFor();
  const other = await device(await login(app.url, user));
  await edit(other, original.title, remote);
  await revokeWhileOffline(page, other);
  expect(await saved()).toEqual([{ id, ...remote }]);
  await signBackIn(page, user);
  await conflict().waitFor();
  const details = await conflict().innerText();
  for (const value of [local.title, remote.title, local.priority, remote.priority])
    expect(details).toContain(value);
  expect(await saved()).toEqual([{ id, ...remote }]);
  await button('Keep mine').click();
  await resolved();
  await expect.poll(saved).toEqual([{ id, ...local, completed: false, version: 3 }]);
}, 30000);
