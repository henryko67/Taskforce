import { launch } from './runtime.js';

// Check live Admin permissions before touching any persistent database.
if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  const { configureIdentity } = await import('./identity.js');
  configureIdentity();
  const { getAuth } = await import('firebase-admin/auth');
  const { randomUUID } = await import('node:crypto');
  try {
    await getAuth().getUser(randomUUID());
  } catch (error) {
    if ((error as { code?: string }).code !== 'auth/user-not-found')
      throw new Error(
        'Firebase Admin access unavailable. Configure Application Default Credentials or use npm run dev.',
      );
  }
}

const app = await launch({
  directory: process.env.FIREBASE_AUTH_EMULATOR_HOST ? '.data/demo' : '.data',
  connectionString: process.env.DATABASE_URL,
  port: Number(process.env.PORT ?? 3100),
});
console.log('Taskforce', app.url, 'OpenAPI', app.url + '/docs/');
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await app.close();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
