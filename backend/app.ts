import { resolve } from 'node:path';
import express, { type ErrorRequestHandler, type Express, type Response } from 'express';
import type { Pool } from 'pg';
import swaggerUi from 'swagger-ui-express';

const columns = 'id, title, priority, completed, created_at AS "createdAt"';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function invalid(res: Response, message: string, field?: string): void {
  res.status(400).json({ code: 'INVALID_REQUEST', message, field });
}

function missing(res: Response): void {
  res.status(404).json({ code: 'NOT_FOUND', message: 'Task not found.' });
}

function validBody(body: unknown, fields: string[]): body is Record<string, unknown> {
  return (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    Object.keys(body).every((key) => fields.includes(key))
  );
}

const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof error.status === 'number' &&
    error.status >= 400 &&
    error.status < 500
  ) {
    return invalid(res, 'Invalid request.');
  }
  res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Could not process the request.' });
};

export function createApp(pool: Pool): Express {
  const app = express();
  app.get('/openapi.yaml', (_req, res) => {
    res.type('application/yaml').sendFile('openapi.yaml', { root: resolve('backend') });
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(null, { swaggerUrl: '/openapi.yaml' }));

  app.use('/api', express.json());
  app.param('id', (_req, res, next, id: string) => {
    if (!uuid.test(id)) return invalid(res, 'Invalid task ID.', 'id');
    next();
  });

  app.get('/api/tasks', async (_req, res) => {
    const result = await pool.query(
      'SELECT ' + columns + ' FROM tasks ORDER BY created_at DESC, id DESC',
    );
    res.json(result.rows);
  });

  app.post('/api/tasks', async (req, res) => {
    const body: unknown = req.body;
    if (!validBody(body, ['title', 'priority']))
      return invalid(res, 'Expected title and priority.');
    // Validate before trimming so tabs and nonbreaking spaces are rejected even at the edges.
    if (typeof body.title !== 'string' || !/^[\p{L}\p{Nd} ]+$/u.test(body.title)) {
      return invalid(res, 'Use only letters, digits and spaces.', 'title');
    }
    const title = body.title.trim();
    if (!title || [...title].length > 200) {
      return invalid(res, 'Enter a title of 1 to 200 characters.', 'title');
    }
    const { priority } = body;
    if (priority !== 'low' && priority !== 'medium' && priority !== 'high') {
      return invalid(res, 'Choose low, medium or high priority.', 'priority');
    }
    const result = await pool.query(
      'INSERT INTO tasks (title, priority) VALUES ($1, $2) RETURNING ' + columns,
      [title, priority],
    );
    res.status(201).json(result.rows[0]);
  });

  app.patch('/api/tasks/:id', async (req, res) => {
    const body: unknown = req.body;
    if (!validBody(body, ['completed']) || typeof body.completed !== 'boolean') {
      return invalid(res, 'Expected a boolean completed field.', 'completed');
    }
    const result = await pool.query(
      'UPDATE tasks SET completed = $1 WHERE id = $2 RETURNING ' + columns,
      [body.completed, req.params.id],
    );
    if (!result.rowCount) return missing(res);
    res.json(result.rows[0]);
  });

  app.delete('/api/tasks/:id', async (req, res) => {
    const result = await pool.query('DELETE FROM tasks WHERE id = $1', [req.params.id]);
    if (!result.rowCount) return missing(res);
    res.status(204).end();
  });

  app.use(handleError);
  return app;
}
