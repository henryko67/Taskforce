import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { launch } from '../runtime.js';
import { account, authenticate, client, login } from './auth.js';

let directory: string;
let app: Awaited<ReturnType<typeof launch>>;
let browser: Browser;
let page: Page;
const title = 'Read newspaper';
const guest = 'Continue as guest';

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'taskforce-guest-'));
  app = await launch({ directory });
  browser = await chromium.launch();
}, 30_000);

afterAll(async () => {
  await browser?.close();
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30_000);

beforeEach(async () => {
  page = await (await browser.newContext()).newPage();
  page.context().setDefaultTimeout(10000);
  await page.goto(app.url);
  await button(page, guest).waitFor();
}, 15000);

afterEach(async () => {
  await Promise.all(browser.contexts().map((context) => context.close()));
});

function button(tab: Page, name: string) {
  return tab.getByRole('button', { name, exact: true });
}
function input(tab: Page) {
  return tab.getByRole('textbox', { name: 'Task title' });
}
function rows(tab: Page) {
  return tab.getByRole('checkbox', { name: title, exact: true });
}

async function createGuest() {
  await button(page, guest).click();
  await input(page).fill(title);
  await button(page, 'Add task').click();
  await rows(page).waitFor();
}

async function enterAccount(user: Awaited<ReturnType<typeof account>>) {
  await button(page, 'Sign in').click();
  await page.getByLabel('Email', { exact: true }).fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(user.password);
  await button(page, 'Sign in').click();
  await button(page, 'Import tasks').waitFor();
}

async function localState(tab: Page) {
  return tab.evaluate(async () => {
    const open = indexedDB.open('taskforce-local');
    return new Promise<string>((resolve, reject) => {
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const read = db.transaction('lists').objectStore('lists').get('guest');
        read.onsuccess = () =>
          resolve(!read.result ? 'absent' : read.result.pending ? 'pending' : 'active');
        read.onerror = () => reject(read.error);
        db.close();
      };
    });
  });
}

test('guest changes stay local and declining an import deletes them across tabs', async () => {
  const traffic: string[] = [];
  page.on('request', (req) => {
    if (
      /^\/api\/(tasks|events)/.test(new URL(req.url()).pathname) ||
      req.postData()?.includes(title)
    )
      traffic.push(req.url());
  });
  await createGuest();
  await rows(page).click();
  await page.getByRole('checkbox', { name: title, checked: true }).waitFor();
  expect(await localState(page)).toBe('active');
  expect(traffic).toEqual([]);
  const user = await account();
  await enterAccount(user);
  const tab = await page.context().newPage();
  await tab.goto(app.url);
  await button(tab, 'No').waitFor();
  await button(page, 'No').click();
  for (const current of [page, tab])
    await button(current, 'Import tasks').waitFor({ state: 'hidden' });
  expect(await localState(page)).toBe('absent');
  await input(page).waitFor();
  expect(await rows(page).count()).toBe(0);
  expect(traffic.some((url) => url.endsWith('/tasks/import'))).toBe(false);
  await button(page, 'Sign out').click();
  await button(page, guest).click();
  await input(page).waitFor();
  expect(await rows(page).count()).toBe(0);
}, 30000);

test.each(['Sign out', 'Sign out everywhere'])(
  '%s removes an unanswered guest offer without uploading',
  async (action) => {
    await createGuest();
    let imports = 0;
    page.on('request', (req) => {
      if (req.url().endsWith('/tasks/import')) imports++;
    });
    await enterAccount(await account());
    expect(await localState(page)).toBe('active');
    await button(page, action).click();
    await button(page, guest).waitFor();
    expect(await localState(page)).toBe('absent');
    expect(imports).toBe(0);
    await page.reload();
    await button(page, guest).click();
    await input(page).waitFor();
    expect(await rows(page).count()).toBe(0);
  },
  30000,
);

test('automatic session expiry preserves an unanswered guest list', async () => {
  await createGuest();
  const user = await account();
  await enterAccount(user);
  await input(page).waitFor();
  await app.pool.query(
    "UPDATE sessions SET expires_at=now()-interval '1 second' WHERE owner_id IN (SELECT id FROM owners WHERE email=$1)",
    [user.email],
  );
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await button(page, guest).click();
  await rows(page).waitFor();
}, 30000);

test('explicit transfer clears both tabs and normal logout leaves another browser signed in', async () => {
  const user = await account();
  const device = await login(app.url, user);
  await client(device).post('/api/tasks').send({ title, priority: 'high' }).expect(201);
  const other = await browser.newPage();
  other.setDefaultTimeout(10000);
  await authenticate(other.context(), device);
  await other.goto(app.url);
  await rows(other).waitFor();

  await createGuest();
  const tab = await page.context().newPage();
  await tab.goto(app.url);
  await button(tab, guest).click();
  await rows(tab).waitFor();
  await input(tab).fill('Unsubmitted draft');
  await enterAccount(user);
  await button(tab, 'Import tasks').waitFor();
  const before = await client(device).get('/api/tasks').expect(200);
  expect(before.body).toHaveLength(1);
  await button(page, 'Import tasks').click();
  await rows(page).nth(1).waitFor();
  await rows(other).nth(1).waitFor();
  await expect.poll(() => localState(page), { timeout: 5000 }).toBe('absent');
  expect(await localState(tab)).toBe('absent');
  const saved = await client(device).get('/api/tasks').expect(200);
  expect(saved.body).toHaveLength(2);
  expect(saved.body[0].id).not.toBe(saved.body[1].id);

  await rows(tab).nth(1).waitFor();
  expect(await input(tab).inputValue()).toBe('');
  await page.goto(app.url + '/?signedIn');
  await rows(page).nth(1).waitFor();
  await button(page, 'Sign out').click();
  await button(page, guest).waitFor();
  await page.goBack();
  for (const current of [page, tab]) {
    await button(current, guest).waitFor();
    expect(await rows(current).count()).toBe(0);
    await current.reload();
    await button(current, guest).waitFor();
    expect(await rows(current).count()).toBe(0);
  }
  await button(page, guest).click();
  await input(page).waitFor();
  expect(await rows(page).count()).toBe(0);
  await other.reload();
  await rows(other).nth(1).waitFor();
}, 45000);

test.each(['reload', 'sign out'])(
  'a lost import acknowledgement survives %s and reconciles the same batch',
  async (action) => {
    await createGuest();
    const user = await account();
    await enterAccount(user);
    const keys: string[] = [];
    page.on('request', (req) => {
      if (req.url().endsWith('/api/tasks/import')) keys.push(req.headers()['idempotency-key']);
    });
    await page.route(
      '**/api/tasks/import',
      async (route) => {
        await route.fetch();
        await route.abort('failed');
      },
      { times: 1 },
    );
    await button(page, 'Import tasks').click();
    await button(page, 'Retry import').waitFor();
    expect(await localState(page)).toBe('pending');
    if (action === 'reload') await page.reload();
    else {
      await button(page, 'Sign out').click();
      await button(page, guest).waitFor();
      expect(await localState(page)).toBe('pending');
      await page.getByLabel('Email', { exact: true }).fill(user.email);
      await page.getByLabel('Password', { exact: true }).fill(user.password);
      await button(page, 'Sign in').click();
    }
    await rows(page).waitFor();
    await expect.poll(() => localState(page), { timeout: 5000 }).toBe('absent');
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    const session = await login(app.url, user);
    const list = await client(session).get('/api/tasks').expect(200);
    expect(list.body).toEqual([expect.objectContaining({ title })]);
  },
  30000,
);

test('the import preview lists every duplicate with its priority and completion state before sending', async () => {
  await page.setViewportSize({ width: 360, height: 780 });
  await createGuest();
  await rows(page).click();
  await page.getByRole('checkbox', { name: title, checked: true }).waitFor();
  await input(page).fill(title);
  await page.getByRole('combobox', { name: 'Priority', exact: true }).selectOption('high');
  await button(page, 'Add task').click();
  await rows(page).nth(1).waitFor();
  const imports: string[] = [];
  page.on('request', (req) => {
    if (req.url().endsWith('/tasks/import')) imports.push(req.method());
  });
  await enterAccount(await account());
  const list = page.getByRole('list', { name: 'Tasks to import' });
  await list.waitFor();
  const labels = await list.getByRole('listitem').allInnerTexts();
  expect(labels).toHaveLength(2);
  expect(labels.every((label) => label.includes(title))).toBe(true);
  expect(labels.some((label) => /medium/i.test(label) && /completed/i.test(label))).toBe(true);
  expect(labels.some((label) => /high/i.test(label) && /active/i.test(label))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect(imports).toEqual([]);
  await button(page, 'Import tasks').click();
  await rows(page).nth(1).waitFor();
  expect(imports).toEqual(['POST']);
  expect(
    await rows(page).evaluateAll(
      (items) => items.filter((el) => (el as HTMLInputElement).checked).length,
    ),
  ).toBe(1);
}, 30000);

test('a changed local snapshot requires review before import', async () => {
  await createGuest();
  await enterAccount(await account());
  const preview = page.getByRole('list', { name: 'Tasks to import' });
  await preview.getByText(title, { exact: true }).waitFor();
  // Simulate a committed write whose cross-tab notification has not yet arrived.
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('taskforce-local');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('lists', 'readwrite');
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => reject(tx.error);
          const store = tx.objectStore('lists');
          const read = store.get('guest');
          read.onsuccess = () => {
            const list = read.result;
            list.tasks[0].title = 'Revised task';
            list.revision += 1n;
            store.put(list, 'guest');
          };
        };
      }),
  );
  let sent = 0;
  page.on('request', (req) => {
    if (req.url().endsWith('/tasks/import')) sent++;
  });
  await button(page, 'Import tasks').click();
  await preview.getByText('Revised task', { exact: true }).waitFor();
  expect(sent).toBe(0);
  await button(page, 'Import tasks').click();
  await page.getByRole('checkbox', { name: 'Revised task' }).waitFor();
  expect(sent).toBe(1);
}, 30000);

test('sign-in opens the private list in an already open sign-in tab without reloading', async () => {
  const user = await account();
  const device = await login(app.url, user);
  await client(device).post('/api/tasks').send({ title, priority: 'high' }).expect(201);
  const tab = await page.context().newPage();
  await tab.goto(app.url);
  await button(tab, guest).waitFor();
  let navigated = false;
  tab.on('framenavigated', () => {
    navigated = true;
  });
  await page.getByLabel('Email', { exact: true }).fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(user.password);
  await button(page, 'Sign in').click();
  await rows(page).waitFor();
  await rows(tab).waitFor({ timeout: 3000 });
  expect(navigated).toBe(false);
  await button(tab, 'Sign out').click();
  await button(page, guest).waitFor();
  await button(tab, guest).waitFor();
  expect(await rows(page).count()).toBe(0);
}, 15000);

test('logout cancels a sibling session restore before private tasks can appear', async () => {
  const user = await account();
  const tab = await page.context().newPage();
  await tab.goto(app.url);
  await button(tab, guest).waitFor();
  let ready!: () => void;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const canceled = tab.waitForEvent(
    'requestfailed',
    (req) => req.url() === app.url + '/api/session',
  );
  await tab.route('**/api/session', async (route) => {
    const response = await route.fetch();
    ready();
    await released;
    await route.fulfill({ response });
  });
  try {
    await page.getByLabel('Email', { exact: true }).fill(user.email);
    await page.getByLabel('Password', { exact: true }).fill(user.password);
    await button(page, 'Sign in').click();
    await button(page, 'Sign out').waitFor();
    await held;
    await button(page, 'Sign out').click();
    await button(page, guest).waitFor();
    await button(tab, guest).waitFor();
  } finally {
    release();
  }
  await canceled;
  await tab.unrouteAll({ behavior: 'wait' });
  expect(await button(tab, 'Sign out').count()).toBe(0);
  expect(await input(tab).count()).toBe(0);
}, 15000);
