import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import request from 'supertest';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { launch } from '../runtime.js';

let directory: string;
let app: Awaited<ReturnType<typeof launch>>;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'todo-create-'));
  app = await launch({ directory });
}, 30_000);

afterAll(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30_000);

async function verifySaved(body: unknown, title: string, priority: string) {
  const { rows } = await app.pool.query<{ id: string; created_at: Date }>(
    'SELECT id, created_at FROM tasks WHERE title = $1 AND priority = $2 AND completed = false',
    [title, priority],
  );
  expect(rows).toHaveLength(1);
  const [saved] = rows;
  if (!saved) throw new Error('Missing saved task');
  expect(saved.id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  expect(body).toStrictEqual({
    id: saved.id,
    title,
    priority,
    completed: false,
    createdAt: saved.created_at.toISOString(),
  });
}

test('the built form posts the chosen priority and shows the saved task', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(app.url);
    const title = 'Buy milk 2';
    const priority = 'high';
    await page.getByRole('textbox', { name: 'Task title' }).fill(title);
    await page.getByRole('combobox', { name: 'Priority', exact: true }).selectOption(priority);
    const endpoint = new URL('/api/tasks', app.url).href;
    const [response] = await Promise.all([
      page.waitForResponse((res) => res.url() === endpoint && res.request().method() === 'POST'),
      page.getByRole('button', { name: 'Add task' }).click(),
    ]);
    expect(response.request().postDataJSON()).toStrictEqual({ title, priority });
    expect(response.status()).toBe(201);
    await verifySaved(await response.json(), title, priority);
    const checkbox = page.getByRole('checkbox', { name: title, exact: true });
    await checkbox.waitFor();
    expect(await checkbox.isChecked()).toBe(false);
  } finally {
    await browser.close();
  }
}, 30_000);

test.each([
  { title: 'A', priority: 'low' },
  { title: '  우유  ٢  ', priority: 'medium' },
  { title: '  ' + '𐐀'.repeat(200) + '  ', priority: 'high' },
])('POST accepts a valid $priority task', async ({ title, priority }) => {
  const response = await request(app.url)
    .post('/api/tasks')
    .send({ title, priority })
    .expect('Content-Type', /json/)
    .expect(201);
  await verifySaved(response.body, title.trim(), priority);
});

const valid = { title: 'Study', priority: 'low' };
test.each([
  ['missing title', { priority: 'low' }],
  ['non-string title', { ...valid, title: 1 }],
  ['empty title', { ...valid, title: '' }],
  ['spaces only', { ...valid, title: '   ' }],
  ['201 code points', { ...valid, title: '𐐀'.repeat(201) }],
  ['punctuation', { ...valid, title: 'Study!' }],
  ['emoji', { ...valid, title: 'Study📖' }],
  ['internal tab', { ...valid, title: 'Study\tnow' }],
  ['leading newline', { ...valid, title: '\nStudy' }],
  ['missing priority', { title: 'Study' }],
  ['non-string priority', { ...valid, priority: 1 }],
  ['unknown priority', { ...valid, priority: 'urgent' }],
  ['uppercase priority', { ...valid, priority: 'LOW' }],
  ['padded priority', { ...valid, priority: ' low ' }],
  ['unexpected field', { ...valid, completed: true }],
] as const)('POST rejects %s without inserting a task', async (_, payload) => {
  const count = async () => (await app.pool.query('SELECT count(*) FROM tasks')).rows;
  const before = await count();
  const response = await request(app.url)
    .post('/api/tasks')
    .send(payload)
    .expect('Content-Type', /json/)
    .expect(400);
  const body: unknown = response.body;
  expect(body).toStrictEqual({
    code: 'INVALID_REQUEST',
    message: expect.stringMatching(/\S/),
    ...(body && typeof body === 'object' && 'field' in body ? { field: expect.any(String) } : {}),
  });
  expect(await count()).toEqual(before);
});
