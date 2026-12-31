import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { chromium, type Page } from 'playwright';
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

async function expectNoPersistence(page: Page) {
  const persisted = await page.evaluate(
    async () =>
      [...Object.keys(localStorage), ...Object.keys(sessionStorage)].some((key) =>
        key.startsWith('firebase:authUser:'),
      ) || (await indexedDB.databases()).some((db) => db.name === 'firebaseLocalStorageDb'),
  );
  expect(persisted).toBe(false);
}

async function access({ onTestFinished }: TestContext, script?: string) {
  expect(process.env.FIREBASE_AUTH_EMULATOR_HOST).toBe('127.0.0.1:9099');
  const directory = await mkdtemp(join(tmpdir(), 'taskforce-verification-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const app = await launch({ directory });
  onTestFinished(() => app.close());
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const field = page.getByLabel('Password', { exact: true });
  async function signIn(value: string, outcome: 'verified' | 'unverified' | 'invalid') {
    await field.fill(value);
    await button('Sign in').click();
    if (outcome === 'verified') return button('Sign out').waitFor();
    const message =
      outcome === 'invalid'
        ? 'Check your email address and password.'
        : 'Verify your email before signing in.';
    await page.getByText(message, { exact: true }).waitFor();
  }
  async function sessionEmail() {
    const response = await page.request.get(app.url + '/api/session');
    const result = (await response.json()) as { user: { email: string } | null };
    return result.user?.email ?? null;
  }

  if (script) {
    await page.route('**/assets/*.js', (route) =>
      route.fulfill({ contentType: 'text/javascript', body: script }),
    );
  }
  await page.goto(app.url);
  return { page, button, field, signIn, sessionEmail, pool: app.pool, origin: app.url };
}

test('registration requires matching passwords and only a verified login starts a session', async (context) => {
  const { page, button, field, signIn, sessionEmail, origin } = await access(context);
  const email = randomUUID() + '@example.test';
  const password = randomUUID();
  const confirm = page.getByLabel('Confirm password');
  const resend = button('Resend verification email');
  let attempts = 0;
  let credentialLeak = false;
  const exchanges: string[][] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    const body = request.postData() ?? '';
    if (url.origin === emulator && request.method() === 'POST' && body.includes(password))
      attempts++;
    if (url.origin !== origin) return;
    // Collect only booleans and field names so failures never print secrets.
    if (url.href.includes(password) || body.includes(password) || /"password"/i.test(body))
      credentialLeak = true;
    if (url.pathname === '/api/session' && request.method() === 'POST')
      exchanges.push(Object.keys(request.postDataJSON()).sort());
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
  await expectNoPersistence(page);
  expect(await confirm.count()).toBe(0);
  expect(await sessionEmail()).toBeNull();
  expect(attempts).toBeGreaterThan(0);
  const initial = await links(email);
  expect(initial.length).toBe(1);

  await signIn(randomUUID(), 'invalid');
  expect(await resend.count()).toBe(0);
  await signIn(password, 'unverified');
  expect(await sessionEmail()).toBeNull();
  const pending = await links(email);
  expect(pending.length).toBe(1);
  expect(pending[0] === initial[0]).toBe(true);

  await resend.click();
  await page.getByText('Verification email sent. Check your inbox, then sign in.').waitFor();
  expect(await sessionEmail()).toBeNull();
  await expectNoPersistence(page);
  const fresh = (await links(email)).find((link) => !initial.includes(link));
  if (!fresh) throw new Error('Resend did not create a fresh link');
  expect((await fetch(fresh, { redirect: 'error' })).status).toBe(200);
  expect((await fetch(fresh, { redirect: 'error' })).status).toBe(400);

  expect(exchanges).toHaveLength(0);
  await signIn(password, 'verified');
  expect(exchanges).toEqual([['idToken', 'remember']]);
  expect(credentialLeak).toBe(false);
  await expectNoPersistence(page);
  await page.reload();
  await button('Sign out').waitFor();
  expect(await sessionEmail()).toBe(email);
  await button('Sign out').click();
  await button('Sign in').waitFor();
  expect(await sessionEmail()).toBeNull();
}, 30000);

async function requestReset(context: TestContext) {
  const ui = await access(context);
  const { email, password } = await account(false);
  return { password, ...(await resetInTab(ui, email)) };
}

async function resetInTab(ui: Awaited<ReturnType<typeof access>>, email: string) {
  const { page, button, signIn, sessionEmail } = ui;
  await button('Forgot password?').click();
  await page.getByLabel('Email', { exact: true }).fill(email);
  await button('Send reset email').click();
  await page.getByText('Check your email for a password reset link.').waitFor();
  await expectNoPersistence(page);
  expect(await sessionEmail()).toBeNull();
  const sent = await links(email, 'PASSWORD_RESET');
  expect(sent.length).toBe(1);
  const oobCode = new URL(sent[0]).searchParams.get('oobCode');

  // Submit the action code to the emulator, as the hosted reset form would.
  async function complete(newPassword: string) {
    const response = await fetch(
      emulator + '/identitytoolkit.googleapis.com/v1/accounts:resetPassword?key=demo-key',
      {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oobCode, newPassword }),
      },
    );
    await expectNoPersistence(page);
    expect(await sessionEmail()).toBeNull();
    return response;
  }
  async function expectSession() {
    expect(await sessionEmail()).toBe(email);
  }
  return { email, complete, signIn, sessionEmail, expectSession };
}

test('only completing a password reset verifies an unverified account', async (context) => {
  const { email, password, complete, signIn, sessionEmail } = await requestReset(context);
  const user = await getAuth().getUserByEmail(email);
  expect(user.emailVerified).toBe(false);
  await signIn(password, 'unverified');
  expect((await complete(randomUUID())).status).toBe(200);
  expect((await getAuth().getUser(user.uid)).emailVerified).toBe(true);
  expect(await sessionEmail()).toBeNull();
}, 30000);

test('after recovery Taskforce rejects the original password and accepts the replacement', async (context) => {
  const { password, complete, signIn, sessionEmail, expectSession } = await requestReset(context);
  const replacement = randomUUID();
  expect((await complete(replacement)).status).toBe(200);
  await signIn(password, 'invalid');
  expect(await sessionEmail()).toBeNull();
  await signIn(replacement, 'verified');
  await expectSession();
}, 30000);

test('a used password reset link cannot change the password again', async (context) => {
  const { complete, signIn, expectSession } = await requestReset(context);
  const replacement = randomUUID();
  expect((await complete(replacement)).status).toBe(200);
  const replay = await complete(randomUUID());
  expect(replay.status).toBe(400);
  expect((await replay.json()).error.message).toBe('INVALID_OOB_CODE');
  await signIn(replacement, 'verified');
  await expectSession();
}, 30000);

test('a failed login after registration can recover the same unverified account in place', async (context) => {
  const ui = await access(context);
  const { page, button, field, signIn, sessionEmail, pool } = ui;
  const email = randomUUID() + '@example.test';
  const password = randomUUID();
  await button('Register').click();
  await page.getByLabel('Email', { exact: true }).fill(email);
  await field.fill(password);
  await page.getByLabel('Confirm password').fill(password);
  await button('Create account').click();
  await page.getByText('Check your email to verify your address, then sign in.').waitFor();
  expect((await links(email)).length).toBe(1);
  const auth = getAuth();
  const original = await auth.getUserByEmail(email);
  expect(original.emailVerified).toBe(false);

  await signIn(randomUUID(), 'invalid');
  expect(await button('Resend verification email').count()).toBe(0);
  expect(await sessionEmail()).toBeNull();

  const { complete, expectSession } = await resetInTab(ui, email);
  expect((await auth.getUser(original.uid)).emailVerified).toBe(false);
  const replacement = randomUUID();
  expect((await complete(replacement)).status).toBe(200);
  expect(await sessionEmail()).toBeNull();
  await signIn(replacement, 'verified');
  await expectSession();

  let token: string | undefined;
  let matches = 0;
  do {
    const batch = await auth.listUsers(1000, token);
    for (const user of batch.users) {
      if (user.email !== email) continue;
      matches++;
      expect(user.uid === original.uid).toBe(true);
      expect(user.emailVerified).toBe(true);
    }
    token = batch.pageToken;
  } while (token);
  expect(matches).toBe(1);
  const owners = await pool.query('SELECT uid FROM owners WHERE email = $1', [email]);
  expect(owners.rowCount).toBe(1);
  expect(owners.rows[0].uid === original.uid).toBe(true);
}, 30000);

test('Express rejects a verified exchange without leaving a session and another account can retry', async (context) => {
  const { page, button, field, sessionEmail, origin, pool, signIn } = await access(context);
  const first = await account();
  const second = await account();
  const email = page.getByLabel('Email', { exact: true });
  await email.fill(first.email);
  await field.fill(first.password);
  let exchanged = false;
  await page.route(origin + '/api/session', async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    exchanged = Boolean(req.postDataJSON().idToken);
    await route.continue({ headers: { ...req.headers(), 'x-csrf-token': 'invalid' } });
  });
  const rejected = page.waitForResponse(
    (r) => r.url() === origin + '/api/session' && r.request().method() === 'POST',
  );
  await button('Sign in').click();
  expect((await rejected).status()).toBe(403);
  await page.getByRole('alert').waitFor();
  expect(exchanged).toBe(true);
  expect(await sessionEmail()).toBeNull();
  expect((await pool.query('SELECT 1 FROM sessions')).rowCount).toBe(0);
  await expectNoPersistence(page);
  await page.unroute(origin + '/api/session');
  await email.fill(second.email);
  await signIn(second.password, 'verified');
  expect(await sessionEmail()).toBe(second.email);
}, 30000);

test('a competing form submission cannot start another Firebase operation during login', async (context) => {
  const { page, button, field, sessionEmail, origin } = await access(context);
  const user = await account();
  await page.getByLabel('Email', { exact: true }).fill(user.email);
  await field.fill(user.password);
  let attempts = 0;
  let exchanges = 0;
  let bootstraps = 0;
  page.on('request', (req) => {
    if (req.url() === origin + '/api/session') {
      if (req.method() === 'POST') exchanges++;
      else if (exchanges === 0) bootstraps++; // Exclude the post-login session recheck.
    }
  });
  const login = emulator + '/**/accounts:signInWithPassword*';
  const blocked = page.waitForRequest(login);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(login, async (route) => {
    attempts++;
    await gate;
    await route.continue();
  });
  try {
    await button('Sign in').click();
    await blocked;
    expect(await field.isDisabled()).toBe(true);
    expect(await button('Register').isDisabled()).toBe(true);
    expect(await button('Forgot password?').isDisabled()).toBe(true);
    // Exercise the submit handler itself even though the button is disabled.
    await page.locator('form').evaluate((form) => (form as HTMLFormElement).requestSubmit());
  } finally {
    release();
  }
  await button('Sign out').waitFor();
  expect({ attempts, exchanges, bootstraps }).toEqual({ attempts: 1, exchanges: 1, bootstraps: 1 });
  expect(await sessionEmail()).toBe(user.email);
}, 30000);

// Substitute only the SDK signOut export in an in-memory bundle. Keep the real
// React submit handler, emulator login, token retrieval and Express listener.
async function failingSignOutBundle() {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    root: 'frontend',
    plugins: [
      {
        name: 'reject-firebase-sign-out',
        enforce: 'pre',
        resolveId(source, importer) {
          if (source === 'firebase/auth' && importer?.endsWith('/src/identity.ts'))
            return '\0test-signout';
        },
        load(id) {
          if (id === '\0test-signout')
            return `
          export * from 'firebase/auth';
          export async function signOut(auth) {
            if (auth.currentUser?.emailVerified) document.documentElement.dataset.cleanup = 'attempted';
            throw new Error('Simulated sign-out failure');
          }`;
        },
      },
    ],
    build: { write: false, rollupOptions: { input: join(process.cwd(), 'frontend/src/main.tsx') } },
  });
  const entry = (Array.isArray(result) ? result : [result])
    .flatMap((out) => ('output' in out ? out.output : []))
    .find((item) => item.type === 'chunk' && item.isEntry);
  if (entry?.type !== 'chunk') throw new Error('Missing test entry');
  expect(entry.code.includes('Simulated sign-out failure')).toBe(true);
  return entry.code;
}

test('failed Firebase sign-out prevents a verified login from reaching Express', async (context) => {
  const { page, button, field, sessionEmail, origin, pool } = await access(
    context,
    await failingSignOutBundle(),
  );
  const user = await account();
  let exchanges = 0;
  page.on('request', (req) => {
    if (req.url() === origin + '/api/session' && req.method() === 'POST') exchanges++;
  });
  await page.getByLabel('Email', { exact: true }).fill(user.email);
  await field.fill(user.password);
  await button('Sign in').click();
  await page.getByText('Sign-in service unavailable. Try again later.').waitFor();
  expect(await page.locator('html').getAttribute('data-cleanup')).toBe('attempted');
  expect(exchanges).toBe(0);
  expect(await sessionEmail()).toBeNull();
  expect((await pool.query('SELECT 1 FROM sessions')).rowCount).toBe(0);
  await expectNoPersistence(page);
}, 30000);
