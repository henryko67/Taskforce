import { randomUUID } from 'node:crypto';
import { getAuth } from 'firebase-admin/auth';
import type { BrowserContext } from 'playwright';
import request from 'supertest';

export async function account(verified = true) {
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9099') {
    throw new Error('Tests require the local Firebase Auth Emulator');
  }
  const email = randomUUID() + '@example.test';
  const password = randomUUID();
  await getAuth().createUser({ email, password, emailVerified: verified });
  const response = await request('http://127.0.0.1:9099')
    .post('/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-taskforce')
    .send({ email, password, returnSecureToken: true })
    .expect(200);
  const idToken: unknown = response.body.idToken;
  if (typeof idToken !== 'string') throw new Error('Missing emulator token');
  return { email, password, idToken };
}

export async function exchange(url: string, idToken: string, remember = false) {
  const agent = request.agent(url);
  const bootstrap = await agent.get('/api/session').expect(200);
  return agent
    .post('/api/session')
    .set('Origin', url)
    .set('X-CSRF-Token', bootstrap.body.csrf)
    .send({ idToken, remember });
}

export async function login(
  url: string,
  user?: Awaited<ReturnType<typeof account>>,
  remember = false,
) {
  const response = await exchange(url, (user ?? (await account())).idToken, remember);
  if (response.status !== 200) throw new Error('Session exchange failed: ' + response.status);
  const owner: unknown = response.body.user.id;
  const csrf: unknown = response.body.csrf;
  const cookies: unknown = response.headers['set-cookie'];
  const header =
    Array.isArray(cookies) && cookies.find((value: string) => value.startsWith('__session='));
  if (typeof owner !== 'string' || typeof csrf !== 'string' || typeof header !== 'string')
    throw new Error('Missing login fields');
  const cookie = header.split(';')[0];
  return { owner, csrf, cookie, header, url };
}

export type Session = Awaited<ReturnType<typeof login>>;

export function client(session: Session, key: string = randomUUID()) {
  return request
    .agent(session.url)
    .set('Origin', session.url)
    .set('Cookie', session.cookie)
    .set('X-CSRF-Token', session.csrf)
    .set('Idempotency-Key', key);
}

export async function authenticate(context: BrowserContext, session: Session) {
  await context.addCookies([
    {
      url: session.url,
      name: '__session',
      value: session.cookie.slice('__session='.length),
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
}
