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
  let db: EmbeddedPostgres | undefined;
  let pool: pg.Pool | undefined;
  let server: import('node:http').Server | undefined;
  async function close() {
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
        onLog: (msg) => {
          if (/FATAL|ERROR|PANIC/.test(msg)) console.error(msg);
        },
      });
      if (!existsSync(resolve(databaseDir, 'PG_VERSION'))) await db.initialise();
      await db.start();
      pool = new pg.Pool(config);
    }
    pool.on('error', (err) => console.error('Idle database connection failed', err.message));
    await migrate(pool);
    const app = createApp(pool);
    app.use(express.static(resolve('frontend/dist')));
    server = app.listen(port, host);
    await once(server, 'listening');
    return { url: 'http://' + host + ':' + (server.address() as AddressInfo).port, pool, close };
  } catch (err) {
    await close();
    throw err;
  }
}
