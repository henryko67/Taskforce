// Only the isolated local development emulator. No credentials, tokens or links printed.
const email = process.argv[2];
if (!email || !/^[^@\s]+@example\.test$/i.test(email)) {
  throw new Error('Use npm run demo:verify -- name@example.test');
}
const base = 'http://127.0.0.1:9098';
const response = await fetch(base + '/emulator/v1/projects/demo-taskforce/oobCodes', {
  redirect: 'error',
});
const { oobCodes } = (await response.json()) as {
  oobCodes: { email: string; requestType: string; oobCode: string }[];
};
const code = oobCodes.findLast(
  (item) => item.email.toLowerCase() === email.toLowerCase() && item.requestType === 'VERIFY_EMAIL',
);
if (!code) throw new Error('Register in the local demo first.');
const result = await fetch(
  base + '/identitytoolkit.googleapis.com/v1/accounts:update?key=demo-key',
  {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ oobCode: code.oobCode }),
  },
);
if (!result.ok) throw new Error('Verification failed. Sign in to request a fresh demo link.');
console.log('Verified in the local emulator. Sign in with your test password.');

export {};
