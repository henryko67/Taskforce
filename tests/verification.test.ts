import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { getAuth } from 'firebase-admin/auth';
import { account } from './auth.js';
import { test, expect, type TestContext } from 'vitest';
import { launch } from '../runtime.js';

const emulator = 'http://127.0.0.1:9099';

async function links(email: string, type: 'VERIFY_EMAIL' | 'PASSWORD_RESET' = 'VERIFY_EMAIL') {
  const response = await fetch(emulator + '/emulator/v1/projects/demo-taskforce/oobCodes', {
    redirect: 'error',
  });
  const { oobCodes } = (await response.json()) as {
    oobCodes: { email: string; requestType: string; oobLink: string }[];
  };
  return oobCodes
    .filter((item) => item.email === email && item.requestType === type)
    .map(({ oobLink }) => {
      const link = new URL(oobLink);
      expect(link.origin).toBe(emulator);
      expect(link.pathname).toBe('/emulator/action');
      expect(link.searchParams.get('mode')).toBe(
        type === 'VERIFY_EMAIL' ? 'verifyEmail' : 'resetPassword',
      );
      expect(Boolean(link.searchParams.get('apiKey'))).toBe(true);
      expect(Boolean(link.searchParams.get('oobCode'))).toBe(true);
      return link.href;
    });
}

async function access({ onTestFinished }: TestContext) {
  expect(process.env.FIREBASE_AUTH_EMULATOR_HOST).toBe('127.0.0.1:9099');
  const directory = await mkdtemp(join(tmpdir(), 'todo-verification-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const app = await launch({ directory });
  onTestFinished(() => app.close());
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const field = page.getByLabel('Password', { exact: true });
  const identity = app.url + '/api/identity';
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
  return { page, button, field, identity, signIn, sessionEmail };
}

test('registration requires matching passwords and only a verified login starts a session', async (context) => {
  const { page, button, field, identity, signIn, sessionEmail } = await access(context);
  const email = randomUUID() + '@example.test';
  const password = randomUUID();
  const confirm = page.getByLabel('Confirm password');
  const resend = button('Resend verification email');
  let attempts = 0;
  page.on('request', (request) => {
    if (request.url() === identity) attempts++;
  });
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
  expect((await fetch(fresh, { redirect: 'error' })).status).toBe(200);
  expect((await fetch(fresh, { redirect: 'error' })).status).toBe(400);

  expect((await signIn(password)).status()).toBe(200);
  await button('Sign out').waitFor();
  await page.reload();
  await button('Sign out').waitFor();
  expect(await sessionEmail()).toBe(email);
  await button('Sign out').click();
  await button('Sign in').waitFor();
  expect(await sessionEmail()).toBeNull();
}, 30000);

async function requestReset(context: TestContext) {
  const { page, button, signIn, sessionEmail } = await access(context);
  const { email, password } = await account(false);
  await button('Forgot password?').click();
  await page.getByLabel('Email', { exact: true }).fill(email);
  await button('Send reset email').click();
  await page.getByText('Check your email for a password reset link.').waitFor();
  const sent = await links(email, 'PASSWORD_RESET');
  expect(sent.length).toBe(1);
  const oobCode = new URL(sent[0]).searchParams.get('oobCode');

  // Submit the action code to the emulator, as the hosted reset form would.
  function complete(newPassword: string) {
    return fetch(
      emulator + '/identitytoolkit.googleapis.com/v1/accounts:resetPassword?key=demo-key',
      {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oobCode, newPassword }),
      },
    );
  }
  async function expectSession() {
    await button('Sign out').waitFor();
    expect(await sessionEmail()).toBe(email);
  }
  return { email, password, complete, signIn, sessionEmail, expectSession };
}

test('only completing a password reset verifies an unverified account', async (context) => {
  const { email, password, complete, signIn, sessionEmail } = await requestReset(context);
  const user = await getAuth().getUserByEmail(email);
  expect(user.emailVerified).toBe(false);
  const denied = await signIn(password);
  expect(denied.status()).toBe(403);
  expect((await denied.json()).code).toBe('EMAIL_NOT_VERIFIED');
  expect((await complete(randomUUID())).status).toBe(200);
  expect((await getAuth().getUser(user.uid)).emailVerified).toBe(true);
  expect(await sessionEmail()).toBeNull();
}, 30000);

test('after recovery Taskforce rejects the original password and accepts the replacement', async (context) => {
  const { password, complete, signIn, sessionEmail, expectSession } = await requestReset(context);
  const replacement = randomUUID();
  expect((await complete(replacement)).status).toBe(200);
  expect((await signIn(password)).status()).toBe(400);
  expect(await sessionEmail()).toBeNull();
  expect((await signIn(replacement)).status()).toBe(200);
  await expectSession();
}, 30000);

test('a used password reset link cannot change the password again', async (context) => {
  const { complete, signIn, expectSession } = await requestReset(context);
  const replacement = randomUUID();
  expect((await complete(replacement)).status).toBe(200);
  const replay = await complete(randomUUID());
  expect(replay.status).toBe(400);
  expect((await replay.json()).error.message).toBe('INVALID_OOB_CODE');
  expect((await signIn(replacement)).status()).toBe(200);
  await expectSession();
}, 30000);
