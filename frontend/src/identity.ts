import { initializeApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  initializeAuth,
  inMemoryPersistence,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  type Auth,
} from 'firebase/auth';
import { record, request } from './api.js';

export type Intent = 'login' | 'register' | 'reset';
class VerificationNotice extends Error {}
export class VerificationRequired extends VerificationNotice {}

const unavailable = 'Sign-in service unavailable. Try again later.';
let client: Auth | undefined;

async function identityClient(signal: AbortSignal) {
  if (client) return client;
  const { data } = await request('identity', 'GET', undefined, undefined, undefined, signal);
  signal.throwIfAborted();
  if (!record(data)) throw new Error(unavailable);
  const { apiKey, projectId, emulatorUrl } = data;
  // Never send live credentials to an emulator, even after a local server restart.
  const demo = !!document.querySelector('meta[name="local-auth"][content="emulator"]');
  if (
    typeof apiKey !== 'string' ||
    !apiKey ||
    typeof projectId !== 'string' ||
    !projectId ||
    (demo
      ? projectId !== 'demo-taskforce' ||
        typeof emulatorUrl !== 'string' ||
        !/^http:\/\/127\.0\.0\.1:909[89]$/.test(emulatorUrl)
      : emulatorUrl !== null || projectId.startsWith('demo-'))
  )
    throw new Error(unavailable);
  const auth = initializeAuth(initializeApp({ apiKey, projectId }), {
    persistence: inMemoryPersistence,
  });
  if (typeof emulatorUrl === 'string')
    connectAuthEmulator(auth, emulatorUrl, { disableWarnings: true });
  client = auth;
  return auth;
}

export async function authenticate(
  intent: Intent | 'resend',
  email: string,
  password: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const auth = await identityClient(signal);
    signal.throwIfAborted();
    try {
      if (intent === 'reset') {
        await sendPasswordResetEmail(auth, email);
        return null;
      }
      const submit =
        intent === 'register' ? createUserWithEmailAndPassword : signInWithEmailAndPassword;
      const { user } = await submit(auth, email, password);
      signal.throwIfAborted();
      if (intent === 'login') {
        if (!user.emailVerified)
          throw new VerificationRequired('Verify your email before signing in.');
        return await user.getIdToken();
      }
      if (user.emailVerified)
        throw new VerificationNotice('This email is already verified. Sign in to continue.');
      await sendEmailVerification(user);
      return null;
    } finally {
      // Only the Express cookie should carry a login past this exchange.
      await signOut(auth);
    }
  } catch (error) {
    if (error instanceof VerificationNotice) throw error;
    // Provider errors may contain private account details. Only surface fixed messages.
    const code = record(error) ? error.code : undefined;
    if (code === 'auth/too-many-requests' || code === 'auth/quota-exceeded')
      throw new Error('Please wait before trying again.');
    if (intent === 'reset' && code === 'auth/user-not-found') return null;
    if (code === 'auth/invalid-email') throw new Error('Enter a valid email.');
    if (code === 'auth/email-already-in-use' || code === 'auth/weak-password')
      throw new Error('Could not create an account. Check the address or try signing in.');
    if (
      code === 'auth/invalid-credential' ||
      code === 'auth/user-not-found' ||
      code === 'auth/wrong-password' ||
      code === 'auth/user-disabled'
    )
      throw new Error('Check your email address and password.');
    throw new Error(unavailable);
  }
}
