import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import type { Pool } from 'pg';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('Missing live Firebase setting: ' + name);
  return value;
}

export function configureIdentity() {
  const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  if (
    emulator !== undefined &&
    (process.env.NODE_ENV === 'production' ||
      process.env.FIREBASE_PROJECT_ID ||
      !/^127\.0\.0\.1:909[89]$/.test(emulator))
  ) {
    throw new Error('Refusing to combine live settings with an Auth emulator.');
  }
  const projectId = emulator ? 'demo-taskforce' : required('FIREBASE_PROJECT_ID');
  if (!emulator && projectId.startsWith('demo-'))
    throw new Error('Use npm run dev for demo projects.');
  const firebase = {
    projectId,
    authDomain: projectId + '.firebaseapp.com',
    apiKey: emulator ? 'demo-key' : required('FIREBASE_WEB_API_KEY'),
    appId: emulator ? '1:123456789:web:demo' : required('FIREBASE_WEB_APP_ID'),
  };
  const app = getApps()[0] ?? initializeApp({ projectId });
  if (app.options.projectId !== projectId)
    throw new Error('Cannot change Firebase project during runtime.');
  return { firebase, emulatorUrl: emulator ? 'http://' + emulator : null };
}

// A UID is meaningful only within its issuing project. Never accept test
// identities against an existing live session database, or vice versa.
export async function bindProject(pool: Pool, projectId: string) {
  await pool.query(
    'CREATE TABLE IF NOT EXISTS taskforce_project (singleton boolean PRIMARY KEY CHECK (singleton), project_id text NOT NULL)',
  );
  await pool.query('INSERT INTO taskforce_project VALUES (true,$1) ON CONFLICT DO NOTHING', [
    projectId,
  ]);
  const { rows } = await pool.query('SELECT project_id FROM taskforce_project');
  if (rows[0]?.project_id !== projectId)
    throw new Error('This database belongs to a different Firebase project.');
}

export async function verifyIdentity(idToken: string) {
  const auth = getAuth();
  const token = await auth.verifyIdToken(idToken, true);
  const age = Date.now() / 1000 - token.auth_time;
  if (!token.email_verified || !token.email || !Number.isFinite(age) || age > 300 || age < -60)
    throw new Error('Sign in again with a verified address.');
  const account = await auth.getUser(token.uid);
  if (!account.emailVerified || account.disabled || account.email !== token.email)
    throw new Error('Account no longer valid.');
  return { uid: token.uid, email: token.email, authTime: token.auth_time };
}

export async function checkIdentity(uid: string, authTime: number): Promise<boolean> {
  try {
    const account = await getAuth().getUser(uid);
    const validSince = account.tokensValidAfterTime
      ? Date.parse(account.tokensValidAfterTime) / 1000
      : 0;
    return !account.disabled && account.emailVerified && validSince <= authTime;
  } catch (error) {
    if ((error as { code?: string }).code === 'auth/user-not-found') return false;
    throw error;
  }
}
