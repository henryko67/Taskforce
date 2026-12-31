import { authenticate, login, type Session } from './auth.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { launch } from '../runtime.js';

let directory: string;
let app: Awaited<ReturnType<typeof launch>>;
let browser: Browser;
let session: Session;
let page: Page;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'taskforce-frontend-'));
  app = await launch({ directory });
  browser = await chromium.launch();
  session = await login(app.url);
}, 30_000);

afterAll(async () => {
  await browser?.close();
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30_000);

beforeEach(async () => {
  await app.pool.query('TRUNCATE tasks');
  page = await browser.newPage({ colorScheme: 'light' });
  page.setDefaultTimeout(10_000);
  await authenticate(page.context(), session);
  await page.goto(app.url);
  await page.getByRole('textbox', { name: 'Task title' }).waitFor();
}, 30_000);

afterEach(async () => {
  await page?.close();
});

async function add(title: string) {
  await page.getByRole('textbox', { name: 'Task title' }).fill(title);
  await page.getByRole('button', { name: 'Add task' }).click();
  const checkbox = page.getByRole('checkbox', { name: title, exact: true });
  await checkbox.waitFor();
  return checkbox;
}

test('a failed submission keeps the title and priority for a successful retry', async () => {
  const title = 'Reserve tickets';
  const input = page.getByRole('textbox', { name: 'Task title' });
  const priority = page.getByRole('combobox', { name: 'Priority', exact: true });
  const submit = page.getByRole('button', { name: 'Add task' });
  await input.fill(title);
  await priority.selectOption('high');
  // Intercept just the first submission so the retry reaches the real API.
  await page.route('**/api/tasks', (route) =>
    route.request().method() === 'POST'
      ? route
          .fulfill({
            status: 500,
            json: { code: 'INTERNAL_ERROR', message: 'Could not save task.' },
          })
          .then(() => page.unroute('**/api/tasks'))
      : route.continue(),
  );
  await submit.click();
  const alert = page.getByRole('alert');
  await alert.waitFor();
  expect(await alert.innerText()).toContain('Could not save task.');
  expect(await input.inputValue()).toBe(title);
  expect(await priority.inputValue()).toBe('high');
  expect(await page.getByRole('checkbox').count()).toBe(0);

  await submit.click();
  await page.getByRole('checkbox', { name: title }).waitFor();
  expect(await alert.count()).toBe(0);
  await expect.poll(() => input.inputValue(), { timeout: 5000 }).toBe('');
  const { rows } = await app.pool.query('SELECT title, priority FROM tasks');
  expect(rows).toEqual([{ title, priority: 'high' }]);
}, 30_000);

test('dark mode survives reload even when the system prefers light', async () => {
  const background = () =>
    page.locator('body').evaluate((body) => getComputedStyle(body).backgroundColor);
  const toggle = page.getByRole('button', { name: 'Switch to dark mode' });
  await toggle.waitFor();
  const light = await background();
  await toggle.click();
  const switchToLight = page.getByRole('button', { name: 'Switch to light mode' });
  await switchToLight.waitFor();
  const dark = await background();
  expect(dark).not.toBe(light);
  await page.reload();
  await switchToLight.waitFor();
  expect(await background()).toBe(dark);
}, 30_000);

test('Active and Completed each show only tasks with the corresponding state', async () => {
  const active = await add('Pack lunch');
  const completed = await add('Wash fruit');
  await completed.click();
  await page.getByRole('checkbox', { name: 'Wash fruit', checked: true }).waitFor();

  await page.getByRole('button', { name: 'Active', exact: true }).click();
  await completed.waitFor({ state: 'hidden' });
  expect(await active.isChecked()).toBe(false);
  expect(await page.getByRole('checkbox').count()).toBe(1);

  await page.getByRole('button', { name: 'Completed', exact: true }).click();
  await active.waitFor({ state: 'hidden' });
  expect(await completed.isChecked()).toBe(true);
  expect(await page.getByRole('checkbox').count()).toBe(1);

  await page.getByRole('button', { name: 'All', exact: true }).click();
  await active.waitFor();
  expect(await page.getByRole('checkbox').count()).toBe(2);
}, 30_000);
