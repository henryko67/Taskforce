import { taskLimit } from './task-limit.js';
import type { Express, Request } from 'express';
import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.js';
import { hash, HttpError, invalid, validBody } from './http.js';
import { digest, lockSession } from './session.js';

const columns = 'id, title, priority, completed, version, created_at AS "createdAt"';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type TaskInput = { title?: string; priority?: 'low' | 'medium' | 'high'; completed?: boolean };

function parseTask(body: unknown, mode: 'create' | 'edit'): TaskInput {
  const fields = mode === 'create' ? ['title', 'priority'] : ['title', 'priority', 'completed'];
  if (!validBody(body, fields) || Object.keys(body).length === 0) {
    return invalid('Expected a nonempty object with allowed task fields.');
  }
  const values: TaskInput = {};
  if (mode === 'create' || 'title' in body) {
    // Validate before trimming so tabs and nonbreaking spaces are rejected even at the edges.
    if (typeof body.title !== 'string' || !/^[\p{L}\p{Nd} ]+$/u.test(body.title)) {
      return invalid('Use only letters, digits and spaces.', 'title');
    }
    const title = body.title.trim();
    if (!title || [...title].length > 200) {
      return invalid('Enter a title of 1 to 200 characters.', 'title');
    }
    values.title = title;
  }
  if (mode === 'create' || 'priority' in body) {
    const { priority } = body;
    if (priority !== 'low' && priority !== 'medium' && priority !== 'high') {
      return invalid('Choose low, medium or high priority.', 'priority');
    }
    values.priority = priority;
  }
  if ('completed' in body) {
    if (typeof body.completed !== 'boolean') {
      return invalid('Expected a boolean completed field.', 'completed');
    }
    values.completed = body.completed;
  }
  return values;
}

function parseBatch(body: unknown) {
  if (
    !validBody(body, ['tasks']) ||
    !Array.isArray(body.tasks) ||
    body.tasks.length < 1 ||
    body.tasks.length > 500
  )
    invalid('Import between 1 and 500 tasks.');
  const keys = new Set<string>();
  return body.tasks.map((entry: unknown) => {
    if (
      !validBody(entry, ['sourceKey', 'title', 'priority', 'completed']) ||
      typeof entry.sourceKey !== 'string' ||
      !uuid.test(entry.sourceKey) ||
      typeof entry.completed !== 'boolean'
    )
      invalid('Expected a source key and complete task.');
    const sourceKey = entry.sourceKey.toLowerCase();
    if (keys.has(sourceKey)) invalid('Duplicate source key.');
    keys.add(sourceKey);
    const values = parseTask({ title: entry.title, priority: entry.priority }, 'create');
    return { sourceKey, ...values, completed: entry.completed };
  });
}

function conflict(): never {
  throw new HttpError(409, 'CONFLICT', 'This key was already used with different data.');
}

async function changed(client: PoolClient, id: string) {
  await client.query(
    `UPDATE owners SET revision=revision+1 WHERE id=$1
    RETURNING pg_notify('todo_changed',id::text || ':' || revision::text)`,
    [id],
  );
}

async function importTasks(client: PoolClient, id: string, batch: ReturnType<typeof parseBatch>) {
  let imported = 0;
  for (const task of batch) {
    const fingerprint = hash(JSON.stringify(task));
    const {
      rows: [existing],
    } = await client.query('SELECT fingerprint FROM sources WHERE owner_id=$1 AND source_key=$2', [
      id,
      task.sourceKey,
    ]);
    if (existing) {
      if (existing.fingerprint !== fingerprint) conflict();
      continue;
    }
    await client.query(
      `WITH saved AS (INSERT INTO tasks(owner_id,title,priority,completed)
       VALUES ($1,$2,$3,$4) RETURNING id,owner_id)
       INSERT INTO sources(owner_id,source_key,fingerprint,task_id)
       SELECT owner_id,$5,$6,id FROM saved`,
      [id, task.title, task.priority, task.completed, task.sourceKey, fingerprint],
    );
    imported++;
  }
  if (imported) await changed(client, id);
  return { imported };
}

async function create(client: PoolClient, id: string, values: TaskInput) {
  const result = await client.query(
    'INSERT INTO tasks(owner_id,title,priority) VALUES ($1,$2,$3) RETURNING ' + columns,
    [id, values.title, values.priority],
  );
  await changed(client, id);
  return result.rows[0];
}

async function save(pool: Pool, req: Request, id: string, batch: boolean) {
  const key = req.get('Idempotency-Key');
  if (!key || !uuid.test(key)) invalid('Expected a UUID Idempotency-Key.');
  const input = batch ? parseBatch(req.body) : parseTask(req.body, 'create');
  const fingerprint = hash(JSON.stringify(input));
  return transaction(pool, async (client) => {
    await lockSession(client, id, digest(req));
    const {
      rows: [receipt],
    } = await client.query(
      'SELECT fingerprint,result FROM receipts WHERE owner_id=$1 AND request_key=$2',
      [id, key],
    );
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) conflict();
      // Create receipts from before versioning still describe the original
      // creation, even if the task has since changed or been deleted.
      return batch ? receipt.result : { version: 1, ...receipt.result };
    }
    const result = Array.isArray(input)
      ? await importTasks(client, id, input)
      : await create(client, id, input);
    await client.query(
      'INSERT INTO receipts(owner_id,request_key,fingerprint,result) VALUES ($1,$2,$3,$4)',
      [id, key, fingerprint, result],
    );
    return result;
  });
}

function requiredVersion(req: Request): number {
  const tag = req.get('If-Match');
  if (tag === undefined)
    throw new HttpError(428, 'PRECONDITION_REQUIRED', 'Send the task version in If-Match.');
  const match = /^"([1-9][0-9]{0,9})"$/.exec(tag);
  if (!match || Number(match[1]) > 2147483647)
    invalid('Expected a single quoted positive task version in If-Match.');
  return Number(match[1]);
}

function reconciliationKeys(req: Request, header: string): string[] {
  const keys = req.get(header)?.split(',') ?? [];
  if (keys.length > 100 || keys.some((key) => !uuid.test(key)))
    invalid('Invalid ' + header + ' request keys.');
  return keys;
}

export function tasks(app: Express, pool: Pool) {
  app.get('/api/tasks', async (req, res) => {
    const keys = reconciliationKeys(req, 'X-Pending-Keys');
    const restoreKeys = reconciliationKeys(req, 'X-Restore-Keys');
    const snapshot = await transaction(pool, async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {
        rows: [owner],
      } = await client.query(
        `SELECT revision FROM owners JOIN sessions ON owners.id=sessions.owner_id
         WHERE owners.id=$1 AND digest=$2 AND expires_at>now()`,
        [res.locals.ownerId, digest(req)],
      );
      if (!owner) throw new HttpError(401, 'UNAUTHORIZED', 'Sign in again.');
      const result = await client.query(
        'SELECT ' + columns + ' FROM tasks WHERE owner_id=$1 ORDER BY created_at DESC,id DESC',
        [res.locals.ownerId],
      );
      // A lost POST response can be acknowledged by the same snapshot as the
      // task list. A deleted task still has a receipt and must not be recreated.
      const confirmed = keys.length
        ? (
            await client.query<{ request_key: string }>(
              `SELECT request_key FROM receipts WHERE owner_id=$1 AND request_key=ANY($2::uuid[]) AND result ? 'id'`,
              [res.locals.ownerId, keys],
            )
          ).rows.map((row) => row.request_key)
        : [];
      // A restore uses the same UUID for its source and single-item import.
      // Neither receipt depends on the restored task still being present.
      const restored = restoreKeys.length
        ? (
            await client.query<{ source_key: string }>(
              `SELECT s.source_key FROM sources s
               JOIN receipts r ON r.owner_id=s.owner_id AND r.request_key=s.source_key
               WHERE s.owner_id=$1 AND s.source_key=ANY($2::uuid[]) AND r.result->>'imported'='1'`,
              [res.locals.ownerId, restoreKeys],
            )
          ).rows.map((row) => row.source_key)
        : [];
      return { revision: owner.revision, rows: result.rows, confirmed, restored };
    });
    if (snapshot.confirmed.length) res.set('X-Confirmed-Keys', snapshot.confirmed.join(','));
    if (snapshot.restored.length) res.set('X-Restored-Keys', snapshot.restored.join(','));
    res.set('X-Revision', snapshot.revision).json(snapshot.rows);
  });

  app.post('/api/tasks', taskLimit(pool, 'create'), async (req, res) => {
    const task = await save(pool, req, res.locals.ownerId, false);
    res.status(201).json(task);
  });
  app.post('/api/tasks/import', taskLimit(pool, 'import'), async (req, res) => {
    res.json(await save(pool, req, res.locals.ownerId, true));
  });
  app.param('id', (_req, _res, next, id: string) => {
    if (!uuid.test(id)) invalid('Invalid task ID.', 'id');
    next();
  });
  app.route('/api/tasks/:id').patch(update).delete(update);

  async function update(req: Request, res: import('express').Response) {
    const id: string = res.locals.ownerId;
    const version = requiredVersion(req);
    const values = req.method === 'PATCH' ? parseTask(req.body, 'edit') : null;
    const task = await transaction(pool, async (client) => {
      await lockSession(client, id, digest(req));
      const result = values
        ? await client.query(
            `UPDATE tasks SET title=COALESCE($3,title),priority=COALESCE($4,priority),
          completed=COALESCE($5,completed),version=version+1
          WHERE owner_id=$1 AND id=$2 AND version=$6 RETURNING ` + columns,
            [id, req.params.id, values.title, values.priority, values.completed, version],
          )
        : await client.query('DELETE FROM tasks WHERE owner_id=$1 AND id=$2 AND version=$3', [
            id,
            req.params.id,
            version,
          ]);
      if (!result.rowCount) {
        // lockSession holds the owner lock through both the conditional write
        // and this check. A foreign task must look identical to a missing one.
        const owned = await client.query('SELECT 1 FROM tasks WHERE owner_id=$1 AND id=$2', [
          id,
          req.params.id,
        ]);
        if (!owned.rowCount) throw new HttpError(404, 'NOT_FOUND', 'Task not found.');
        throw new HttpError(
          412,
          'PRECONDITION_FAILED',
          'This task changed. Review the latest version.',
        );
      }
      await changed(client, id);
      return result.rows[0];
    });
    if (values) res.json(task);
    else res.status(204).end();
  }
}
