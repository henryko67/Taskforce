import helmet from 'helmet';
import { configureIdentity, bindProject } from './identity.js';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { resolve } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import express from 'express';
import { createApp } from './backend/app.js';
import { handleError } from './backend/http.js';
import { migrate } from './backend/migrate.js';

const host = '127.0.0.1';
async function freePort() {
  const probe = createServer().listen(0, host);
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

export async function launch({
  directory,
  connectionString,
  port = 0,
}: {
  directory: string;
  connectionString?: string;
  port?: number;
}) {
  const config = configureIdentity();
  if (config.emulatorUrl && connectionString)
    throw new Error('Use an isolated local database for the emulator.');
  let app: ReturnType<typeof createApp> | undefined;
  let db: EmbeddedPostgres | undefined;
  let pool: pg.Pool | undefined;
  let server: import('node:http').Server | undefined;
  async function close() {
    await app?.locals.closeEvents?.();
    if (server?.listening) await new Promise<void>((done) => server?.close(() => done()));
    try {
      await pool?.end();
    } finally {
      await db?.stop();
    }
  }
  try {
    if (connectionString) {
      pool = new pg.Pool({ connectionString });
    } else {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const key = resolve(directory, 'password');
      const databaseDir = resolve(directory, 'postgres');
      if (!existsSync(key))
        await writeFile(key, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
      const config = {
        host,
        port: await freePort(),
        user: 'postgres',
        database: 'postgres',
        password: await readFile(key, 'utf8'),
      };
      db = new EmbeddedPostgres({
        ...config,
        databaseDir,
        authMethod: 'scram-sha-256',
        initdbFlags: ['--encoding=UTF8', '--locale=C'],
        postgresFlags: ['-h', host, '-k', ''],
        onError: () => console.error('Embedded database connection failed.'),
        onLog: (msg) => {
          if (/FATAL|ERROR|PANIC/.test(msg)) console.error('Embedded database reported an error.');
        },
      });
      if (!existsSync(resolve(databaseDir, 'PG_VERSION'))) await db.initialise();
      await db.start();
      pool = new pg.Pool(config);
    }
    pool.on('error', () => console.error('Idle database connection failed'));
    await bindProject(pool, config.projectId);
    await migrate(pool);
    app = createApp(pool, config);
    const outer = express();
    outer.disable('x-powered-by');
    outer.use((req, res, next) =>
      helmet({
        strictTransportSecurity: false,
        contentSecurityPolicy: {
          directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'"],
            // Swagger embeds CSS and the runner SVG contains theme styles.
            styleSrc: [
              "'self'",
              ...(req.path.startsWith('/docs/') || req.path.endsWith('.svg')
                ? ["'unsafe-inline'"]
                : []),
            ],
            baseUri: ["'none'"],
            formAction: ["'self'"],
            connectSrc: ["'self'", config.emulatorUrl ?? 'https://identitytoolkit.googleapis.com'],
            imgSrc: ["'self'", 'data:'],
            frameAncestors: ["'none'"],
            objectSrc: ["'none'"],
            upgradeInsecureRequests: null,
          },
        },
      })(req, res, next),
    );
    if (config.emulatorUrl) {
      outer.get(['/', '/index.html'], async (_req, res) => {
        const html = await readFile(resolve('frontend/dist/index.html'), 'utf8');
        res
          .set('Cache-Control', 'no-store')
          .type('html')
          .send(html.replace('<head>', '<head><meta name="local-auth" content="emulator">'));
      });
    }
    outer.use(app);
    app.use(express.static(resolve('frontend/dist')));
    outer.use(handleError);
    server = outer.listen(port, host);
    await once(server, 'listening');
    return {
      boundAddress: (server.address() as AddressInfo).address,
      url: 'http://' + host + ':' + (server.address() as AddressInfo).port,
      pool,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
