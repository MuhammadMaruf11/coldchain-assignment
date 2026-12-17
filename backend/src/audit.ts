import { createHash } from 'node:crypto';
import { pool, Tx } from './db';
import { canonical } from './util';

/**
 * Appends to a hash-chained audit log INSIDE the caller's transaction (so the audit row commits or
 * rolls back atomically with the business change). A global advisory lock keeps the chain linear.
 * Always call it as the LAST step of a tx to keep the lock hold-time minimal.
 */
export async function audit(c: Tx, actor: string, action: string, entity: string, entityId: string | number, payload: unknown): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock(727001)');
  const last = await c.query('SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1');
  const prev: string = last.rows[0]?.hash ?? 'GENESIS';
  const ts = new Date().toISOString();
  const body = canonical(payload);
  const hash = hashRow(prev, ts, actor, action, entity, String(entityId), body);
  await c.query(
    `INSERT INTO audit_log(ts, actor, action, entity, entity_id, payload, prev_hash, hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [ts, actor, action, entity, String(entityId), body, prev, hash],
  );
}

const hashRow = (prev: string, ts: string, actor: string, action: string, entity: string, entityId: string, payload: string) =>
  createHash('sha256').update([prev, ts, actor, action, entity, entityId, payload].join('|')).digest('hex');

export async function verifyAuditChain(): Promise<{ ok: boolean; rows: number; brokenAtSeq?: number }> {
  const { rows } = await pool.query('SELECT * FROM audit_log ORDER BY seq ASC');
  let prev = 'GENESIS';
  for (const r of rows) {
    const expect = hashRow(prev, r.ts, r.actor, r.action, r.entity, r.entity_id, r.payload);
    if (r.prev_hash !== prev || r.hash !== expect) return { ok: false, rows: rows.length, brokenAtSeq: Number(r.seq) };
    prev = r.hash;
  }
  return { ok: true, rows: rows.length };
}
