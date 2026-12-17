import { Pool, PoolClient } from 'pg';
import { SCHEMA } from './schema';
import { sleep } from './util';

export type Tx = PoolClient;
export type Queryable = Pool | PoolClient;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://coldchain:coldchain@localhost:5432/coldchain',
  max: Number(process.env.PG_POOL_MAX ?? 30),
});

/**
 * Runs fn inside a READ COMMITTED transaction. Row locks (SELECT ... FOR UPDATE, always in
 * ascending id order) provide mutual exclusion; deadlock (40P01) / serialization (40001)
 * failures are retried with jittered backoff, so callers never see them.
 */
export async function withTx<T>(fn: (c: Tx) => Promise<T>, retries = 4): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SET LOCAL lock_timeout = '10s'");
      const result = await fn(c);
      await c.query('COMMIT');
      return result;
    } catch (e: any) {
      await c.query('ROLLBACK').catch(() => undefined);
      if ((e?.code === '40P01' || e?.code === '40001') && attempt < retries) {
        await sleep(15 * 2 ** attempt + Math.random() * 25);
        continue;
      }
      throw e;
    } finally {
      c.release();
    }
  }
}

export async function migrate(): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727000)');
    try {
      await c.query(SCHEMA);
    } finally {
      await c.query('SELECT pg_advisory_unlock(727000)');
    }
  } finally {
    c.release();
  }
}

export async function waitForDb(maxAttempts = 40): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (e) {
      if (i >= maxAttempts) throw e;
      console.log(`[db] waiting for postgres (${i}/${maxAttempts})...`);
      await sleep(1000);
    }
  }
}
