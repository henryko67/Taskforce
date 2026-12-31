import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { transaction } from './db.js';

export async function migrate(pool: Pool): Promise<void> {
  await transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('todo:migrations'))");
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    for (const name of [
      '001_tasks.sql',
      '002_private.sql',
      '003_sync.sql',
      '004_create_bucket.sql',
      '005_task_version.sql',
    ]) {
      const applied = await client.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name]);
      if (applied.rowCount) continue;
      await client.query(await readFile('backend/migrations/' + name, 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES ($1)', [name]);
    }
  });
}
