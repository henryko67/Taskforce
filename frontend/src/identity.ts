import { record, request } from './api.js';

export type Intent = 'login' | 'register' | 'reset';

export async function authenticate(
  intent: Intent | 'resend',
  email: string,
  password: string,
  csrf: string,
  signal: AbortSignal,
): Promise<string | null> {
  const { data } = await request(
    'identity',
    'POST',
    csrf,
    { intent, email, ...(intent !== 'reset' && { password }) },
    undefined,
    signal,
  );
  if (record(data) && (data.idToken === null || typeof data.idToken === 'string')) {
    return data.idToken;
  }
  throw new Error('Unexpected sign-in response. Please try again.');
}
