import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { test, expect } from 'vitest';
import { launch } from '../runtime.js';

const emulator = 'http://127.0.0.1:9099';

async function links(email: string) {
  const response = await fetch(emulator + '/emulator/v1/projects/demo-taskforce/oobCodes', {
    redirect: 'error',
  });
  const { oobCodes } = (await response.json()) as {
    oobCodes: { email: string; requestType: string; oobLink: string }[];
  };
  return oobCodes
    .filter((item) => item.email === email && item.requestType === 'VERIFY_EMAIL')
    .map(({ oobLink }) => {
      const link = new URL(oobLink);
      expect(link.origin).toBe(emulator);
      expect(link.pathname).toBe('/emulator/action');
      expect(link.searchParams.get('mode')).toBe('verifyEmail');
      expect(Boolean(link.searchParams.get('apiKey'))).toBe(true);
      expect(Boolean(link.searchParams.get('oobCode'))).toBe(true);
      return link.href;
    });
}

test('registration requires matching passwords and only a verified login starts a session', async ({
  onTestFinished,
}) => {
  expect(process.env.FIREBASE_AUTH_EMULATOR_HOST).toBe('127.0.0.1:9099');
  const directory = await mkdtemp(join(tmpdir(), 'todo-verification-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const app = await launch({ directory });
  onTestFinished(() => app.close());
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const email = randomUUID() + '@example.test';
  const password = randomUUID();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const field = page.getByLabel('Password', { exact: true });
  const confirm = page.getByLabel('Confirm password');
  const resend = button('Resend verification email');
  const identity = app.url + '/api/identity';
  let attempts = 0;
  page.on('request', (request) => {
    if (request.url() === identity) attempts++;
  });
  async function signIn(value: string) {
    await field.fill(value);
    const response = page.waitForResponse(identity);
    await button('Sign in').click();
    return response;
  }
  async function sessionEmail() {
    const response = await page.request.get(app.url + '/api/session');
    const result = (await response.json()) as { user: { email: string } | null };
    return result.user?.email ?? null;
  }

  await page.goto(app.url);
  await button('Register').click();
  await page.getByLabel('Email', { exact: true }).fill(email);
  await field.fill(password);
  await confirm.fill(password + 'x');
  await button('Create account').click();
  await page.getByText('Passwords do not match.').waitFor();
  expect(attempts).toBe(0);
  await confirm.fill(password);
  await button('Create account').click();
  await page.getByText('Check your email to verify your address, then sign in.').waitFor();
  expect(await confirm.count()).toBe(0);
  expect(await sessionEmail()).toBeNull();
  const initial = await links(email);
  expect(initial.length).toBe(1);

  expect((await signIn(randomUUID())).status()).toBe(400);
  await page.getByText('Check your email address and password.').waitFor();
  expect(await resend.count()).toBe(0);
  const denied = await signIn(password);
  expect(denied.status()).toBe(403);
  expect((await denied.json()).code).toBe('EMAIL_NOT_VERIFIED');
  await page.getByText('Verify your email before signing in.').waitFor();
  expect(await sessionEmail()).toBeNull();
  const pending = await links(email);
  expect(pending.length).toBe(1);
  expect(pending[0] === initial[0]).toBe(true);

  await resend.click();
  await page.getByText('Verification email sent. Check your inbox, then sign in.').waitFor();
  expect(await sessionEmail()).toBeNull();
  const fresh = (await links(email)).find((link) => !initial.includes(link));
  if (!fresh) throw new Error('Resend did not create a fresh link');
  expect((await fetch(fresh, { redirect: 'error' })).status()).toBe(200);
  expect((await fetch(fresh, { redirect: 'error' })).status()).toBe(400);

  expect((await signIn(password)).status()).toBe(200);
  await button('Sign out').waitFor();
  await page.reload();
  await button('Sign out').waitFor();
  expect(await sessionEmail()).toBe(email);
  await button('Sign out').click();
  await button('Sign in').waitFor();
  expect(await sessionEmail()).toBeNull();
}, 30000);
