import type { RequestHandler } from 'express';
import { guard } from './session.js';
import { HttpError, invalid, validBody } from './http.js';

// Fixed operations only. Never forward provider responses, refresh tokens,
// credentials or upstream URLs to logs or to the browser.
async function call(
  operation: 'signInWithPassword' | 'signUp' | 'sendOobCode' | 'lookup',
  payload: object,
) {
  const emulator = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const base = emulator
    ? 'http://' + emulator + '/identitytoolkit.googleapis.com'
    : 'https://identitytoolkit.googleapis.com';
  const key = emulator ? 'demo-key' : process.env.FIREBASE_WEB_API_KEY;
  const unavailable = new HttpError(
    503,
    'UNAVAILABLE',
    'Sign-in service unavailable. Try again later.',
  );
  const response = await fetch(
    base + '/v1/accounts:' + operation + '?key=' + encodeURIComponent(key ?? ''),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
    },
  ).catch(() => {
    throw unavailable;
  });
  const data = (await response.json().catch(() => {
    throw unavailable;
  })) as {
    error?: { message?: string };
    idToken?: string;
    users?: { emailVerified?: boolean }[];
  };
  if (!response.ok) {
    const code = data.error?.message?.split(' ')[0];
    if (
      response.status === 429 ||
      code === 'TOO_MANY_ATTEMPTS_TRY_LATER' ||
      code === 'QUOTA_EXCEEDED'
    )
      throw new HttpError(429, 'RATE_LIMIT', 'Please wait before trying again.');
    if (
      response.status >= 500 ||
      code === 'CONFIGURATION_NOT_FOUND' ||
      code === 'OPERATION_NOT_ALLOWED'
    )
      throw unavailable;
    if (code === 'EMAIL_NOT_FOUND' && operation === 'sendOobCode') return {};
    if (operation === 'signUp')
      invalid('Could not create an account. Check the address or try signing in.');
    invalid('Check your email address and password.');
  }
  return data;
}

export const identity: RequestHandler = async (req, res) => {
  guard(req);
  const body: unknown = req.body;
  if (!validBody(body, ['email', 'password', 'intent'])) invalid('Expected sign-in details.');
  const { email, password, intent } = body;
  if (typeof email !== 'string' || email.length > 254 || !/^\S+@\S+\.\S+$/.test(email))
    invalid('Enter a valid email.', 'email');
  if (intent === 'reset') {
    if ('password' in body) invalid('Reset requires only your email.');
    await call('sendOobCode', { requestType: 'PASSWORD_RESET', email });
    res.json({ idToken: null });
    return;
  }
  if (intent !== 'login' && intent !== 'register' && intent !== 'resend')
    invalid('Choose a valid sign-in action.');
  if (
    typeof password !== 'string' ||
    !password ||
    password.length > 4096 ||
    (intent === 'register' && password.length < 6)
  )
    invalid('Enter a valid password. Use at least six characters to register.', 'password');
  const { idToken } = await call(intent === 'register' ? 'signUp' : 'signInWithPassword', {
    email,
    password,
    returnSecureToken: true,
  });
  if (!idToken) invalid('Could not sign in.');
  // Check credentials first so account status cannot be looked up by address.
  if (intent !== 'register') {
    const user = (await call('lookup', { idToken })).users?.[0];
    if (!user)
      throw new HttpError(503, 'UNAVAILABLE', 'Could not check your account. Try again later.');
    if (!user.emailVerified && intent === 'login')
      throw new HttpError(403, 'EMAIL_NOT_VERIFIED', 'Verify your email before signing in.');
    if (user.emailVerified && intent === 'resend')
      invalid('This email is already verified. Sign in to continue.');
  }
  if (intent === 'register' || intent === 'resend') {
    await call('sendOobCode', { requestType: 'VERIFY_EMAIL', idToken });
    res.json({ idToken: null });
    return;
  }
  res.json({ idToken });
};
