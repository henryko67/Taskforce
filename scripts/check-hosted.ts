import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getAuth } from 'firebase-admin/auth';
import { chromium } from 'playwright';
import { configureIdentity } from '../identity.js';

let stage = 'configuration';
async function checkHosted() {
  const { projectId, emulatorUrl } = configureIdentity();
  if (emulatorUrl) throw new Error();
  const auth = getAuth();
  stage = 'browser startup';
  const browser = await chromium.launch();
  try {
    const email = randomUUID() + '@example.test';
    stage = 'temporary account creation';
    const { uid } = await auth.createUser({ email, password: randomUUID() });
    try {
      stage = 'verification link generation';
      const link = new URL(await auth.generateEmailVerificationLink(email));
      stage = 'verification link validation';
      if (
        link.origin !== 'https://' + projectId + '.firebaseapp.com' ||
        link.pathname !== '/__/auth/action' ||
        link.searchParams.get('mode') !== 'verifyEmail' ||
        !link.searchParams.get('apiKey')?.trim() ||
        !link.searchParams.get('oobCode')?.trim()
      )
        throw new Error();
      stage = 'hosted confirmation page';
      const page = await browser.newPage();
      await page.goto(link.href, { waitUntil: 'domcontentloaded' });
      await page.locator('button:visible').first().click({ timeout: 15000 });
      stage = 'verified account lookup';
      for (let i = 0; i < 20; i++) {
        if ((await auth.getUser(uid)).emailVerified) return;
        await delay(500);
      }
      throw new Error();
    } finally {
      const previous = stage;
      stage = 'temporary account cleanup';
      await auth.deleteUser(uid);
      stage = previous;
    }
  } finally {
    await browser.close();
  }
}

// Provider and browser errors can include the full single-use link.
try {
  await checkHosted();
  console.log('Hosted verification passed and the temporary account was removed.');
} catch {
  console.error('Hosted verification failed during ' + stage + '.');
  process.exitCode = 1;
}
