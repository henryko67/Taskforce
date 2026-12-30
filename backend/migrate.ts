import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

export async function migrate(pool: Pool): Promise<void> {
  const sql = await readFile('backend/migrations/001_tasks.sql', 'utf8');
  await pool.query(sql);
}
