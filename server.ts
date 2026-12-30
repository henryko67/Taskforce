import { launch } from './runtime.js';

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
