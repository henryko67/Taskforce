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
  directory = await mkdtemp(join(tmpdir(), 'todo-guest-'));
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

test('guest changes stay local and declining an import preserves them', async () => {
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
  await button(page, 'Not now').click();
  await input(page).waitFor();
  expect(await rows(page).count()).toBe(0);
  expect(traffic.some((url) => url.endsWith('/tasks/import'))).toBe(false);
  await button(page, 'Sign out').click();
  await button(page, guest).click();
  await page.getByRole('checkbox', { name: title, checked: true }).waitFor();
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
  await rows(tab).waitFor({ state: 'hidden' });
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

  await tab.reload();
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

test('a lost import acknowledgement freezes the list until reload reconciles the same batch', async () => {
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
  await page.reload();
  await rows(page).waitFor();
  await expect.poll(() => localState(page), { timeout: 5000 }).toBe('absent');
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  const session = await login(app.url, user);
  const list = await client(session).get('/api/tasks').expect(200);
  expect(list.body).toEqual([expect.objectContaining({ title })]);
}, 30000);
