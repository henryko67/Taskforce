import { resolve } from 'node:path';
import express, { type Express } from 'express';
import type { Pool } from 'pg';
import swaggerUi from 'swagger-ui-express';
import { events } from './events.js';
import { handleError, limit, HttpError } from './http.js';
import { sessions, requireSession } from './session.js';
import { tasks } from './tasks.js';

export function createApp(
  pool: Pool,
  {
    apiKey,
    projectId,
    emulatorUrl,
  }: { apiKey: string; projectId: string; emulatorUrl: string | null },
): Express {
  const app = express();
  app.disable('etag');
  app.get('/openapi.yaml', (_req, res) => {
    res.type('application/yaml').sendFile('openapi.yaml', { root: resolve('backend') });
  });
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(null, { swaggerUrl: '/openapi.yaml', swaggerOptions: { validatorUrl: null } }),
  );

  app.use(
    '/api',
    (req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      if (
        ['POST', 'PATCH'].includes(req.method) &&
        (req.get('transfer-encoding') || Number(req.get('content-length')) > 0) &&
        !req.is('application/json')
      )
        throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send application/json.');
      next();
    },
    limit(600),
  );
  // Allowlist only public SDK settings. Retired password requests bypass the body parser.
  app.get('/api/identity', (_req, res) => res.json({ apiKey, projectId, emulatorUrl }));
  app.post('/api/identity', (_req, res) => res.sendStatus(404));
  app.use('/api', express.json({ limit: '1mb' }));
  sessions(app, pool);
  app.use(['/api/tasks', '/api/events'], requireSession(pool));
  tasks(app, pool);
  events(app, pool);
  app.use(handleError);
  return app;
}
