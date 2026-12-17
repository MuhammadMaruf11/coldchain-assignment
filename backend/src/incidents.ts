import { z } from 'zod';
import { pool, withTx, Queryable, Tx } from './db';
import { audit } from './audit';
import { notify } from './events';
import { HttpError } from './util';
import { Cargo, Candidate, Move, Strategy, planRescue, makeOllamaRanker, travelMinutes } from './planner';

export const IncidentInput = z.object({
  truckId: z.string().min(1),
  type: z.enum(['COOLING_FAILURE', 'BREAKDOWN', 'DELAY']),
  tempClass: z.enum(['FROZEN', 'CHILLED']).optional(),
  delayMinutes: z.number().int().min(1).max(1440).optional(),
  dedupeKey: z.string().min(1).max(120).optional(),
  actor: z.string().default('iot-gateway'),
});
export type IncidentInput = z.infer<typeof IncidentInput>;

/* ------------------------------------------------------------------ incident intake (alert storms) */

/**
 * Idempotent alert intake. Zone rows of the affected truck are locked first (ordered), which serialises
 * every concurrent alert for that truck. After the lock, duplicates are detected by dedupe_key OR by the
 * existing OPEN incident for (truck,type) — also enforced by a partial unique index as a backstop.
 */
export async function createIncident(input: IncidentInput) {
  const out = await withTx(async (c) => {
    const zones = await c.query('SELECT id FROM truck_zones WHERE truck_id=$1 ORDER BY id FOR UPDATE', [input.truckId]);
    if (zones.rowCount === 0) throw new HttpError(404, 'TRUCK_NOT_FOUND');

    const existing = await c.query(
      `SELECT * FROM incidents WHERE ($1::text IS NOT NULL AND dedupe_key = $1) OR (truck_id = $2 AND type = $3 AND status = 'OPEN') LIMIT 1`,
      [input.dedupeKey ?? null, input.truckId, input.type],
    );
    if (existing.rows[0]) return { incident: existing.rows[0], deduped: true };

    const cur = (await c.query('SELECT status FROM trucks WHERE id=$1', [input.truckId])).rows[0];
    if (cur.status === 'BROKEN_DOWN') {
      throw new HttpError(409, 'TRUCK_ALREADY_BROKEN_DOWN', { truckId: input.truckId, message: 'Truck is already out of service; its cargo is handled by its breakdown incident.' });
    }

    if (input.type === 'BREAKDOWN') {
      await c.query(`UPDATE trucks SET status='BROKEN_DOWN' WHERE id=$1`, [input.truckId]);
      await c.query(`UPDATE truck_zones SET operational=false WHERE truck_id=$1`, [input.truckId]);
    } else if (input.type === 'COOLING_FAILURE') {
      await c.query(`UPDATE trucks SET status='DEGRADED' WHERE id=$1 AND status='ACTIVE'`, [input.truckId]);
      await c.query(`UPDATE truck_zones SET operational=false WHERE truck_id=$1 AND ($2::text IS NULL OR temp_class=$2)`, [input.truckId, input.tempClass ?? null]);
    } else {
      await c.query(`UPDATE trucks SET status='DEGRADED' WHERE id=$1 AND status='ACTIVE'`, [input.truckId]);
    }
    const params = { tempClass: input.tempClass ?? null, delayMinutes: input.delayMinutes ?? 90 };
    const ins = await c.query(
      `INSERT INTO incidents(truck_id,type,params,dedupe_key) VALUES ($1,$2,$3::jsonb,$4) RETURNING *`,
      [input.truckId, input.type, JSON.stringify(params), input.dedupeKey ?? null],
    );
    await audit(c, input.actor, 'INCIDENT_OPENED', 'incident', ins.rows[0].id, { truckId: input.truckId, type: input.type, params });
    return { incident: ins.rows[0], deduped: false };
  });

  let plans: any[] = [];
  if (!out.deduped) {
    // Sub-minute recovery: competing plans are generated automatically; humans only choose.
    for (const strategy of ['BALANCED', 'FASTEST'] as Strategy[]) {
      plans.push(await createPlan(out.incident.id, { strategy, actor: 'rescue-planner' }));
    }
    // A new outage removes rescue capacity other open incidents may have been counting on.
    await refreshPlansAfterTopologyChange(out.incident.id).catch(() => undefined);
    notify('incident');
  }
  return { ...out, plans };
}

/* ------------------------------------------------------------------ at-risk cargo */

export async function loadAtRisk(c: Queryable, inc: any): Promise<Cargo[]> {
  const params = inc.params ?? {};
  const { rows } = await c.query(
    `SELECT a.id AS allocation_id, a.booking_id, a.zone_id, a.pallets, b.temp_class, b.priority, b.spoilage_deadline,
            b.destination, b.customer, z.temp_class AS zone_temp, t.eta_minutes
       FROM allocations a
       JOIN bookings b ON b.id = a.booking_id
       JOIN truck_zones z ON z.id = a.zone_id
       JOIN trucks t ON t.id = z.truck_id
      WHERE a.status = 'ACTIVE' AND a.pallets > 0 AND z.truck_id = $1
      ORDER BY a.id`,
    [inc.truck_id],
  );
  const now = Date.now();
  return rows
    .filter((r: any) => {
      if (inc.type === 'COOLING_FAILURE' && params.tempClass && r.zone_temp !== params.tempClass) return false;
      if (inc.type === 'DELAY') return new Date(r.spoilage_deadline).getTime() < now + (r.eta_minutes + (params.delayMinutes ?? 90)) * 60_000;
      return true;
    })
    .map((r: any): Cargo => ({
      allocationId: r.allocation_id, bookingId: r.booking_id, customer: r.customer, fromZoneId: r.zone_id, pallets: r.pallets,
      tempClass: r.temp_class, priority: r.priority, destination: r.destination, deadline: new Date(r.spoilage_deadline),
    }));
}

async function loadCandidates(c: Queryable, distressedTruckId: string): Promise<Candidate[]> {
  const { rows } = await c.query(
    `SELECT z.id AS zone_id, z.truck_id, t.plate, z.temp_class, (z.capacity - z.booked) AS free, z.capacity, t.lat, t.lng, t.destination
       FROM truck_zones z JOIN trucks t ON t.id = z.truck_id
      WHERE t.status = 'ACTIVE' AND z.operational AND z.truck_id <> $1 AND z.capacity - z.booked > 0
      ORDER BY z.id`,
    [distressedTruckId],
  );
  return rows.map((r: any) => ({ zoneId: r.zone_id, truckId: r.truck_id, plate: r.plate, tempClass: r.temp_class, free: r.free, capacity: r.capacity, lat: r.lat, lng: r.lng, destination: r.destination }));
}

/* ------------------------------------------------------------------ plan creation */

export const ManualMove = z.object({ allocationId: z.number().int(), toZoneId: z.number().int(), pallets: z.number().int().min(1) });
export type ManualMove = z.infer<typeof ManualMove>;

export async function createPlan(incidentId: number, opts: { strategy: Strategy | 'MANUAL'; actor: string; manualMoves?: ManualMove[] }) {
  const incRes = await pool.query('SELECT * FROM incidents WHERE id=$1', [incidentId]);
  const inc = incRes.rows[0];
  if (!inc) throw new HttpError(404, 'INCIDENT_NOT_FOUND');
  if (inc.status !== 'OPEN') throw new HttpError(409, 'INCIDENT_NOT_OPEN', { status: inc.status });

  const cargo = await loadAtRisk(pool, inc);
  const truck = (await pool.query('SELECT lat, lng FROM trucks WHERE id=$1', [inc.truck_id])).rows[0];
  const candidates = await loadCandidates(pool, inc.truck_id);

  let proposal;
  if (opts.strategy === 'MANUAL') {
    // A human override is validated by exactly the same deterministic rules as an automated plan.
    const moves: Move[] = [];
    for (const m of opts.manualMoves ?? []) {
      const item = cargo.find((k) => k.allocationId === m.allocationId);
      const dest = candidates.find((k) => k.zoneId === m.toZoneId);
      if (!item) throw new HttpError(422, 'ALLOCATION_NOT_AT_RISK', { allocationId: m.allocationId });
      if (!dest) throw new HttpError(422, 'DESTINATION_ZONE_NOT_AVAILABLE', { toZoneId: m.toZoneId });
      moves.push({ allocationId: item.allocationId, bookingId: item.bookingId, customer: item.customer, fromZoneId: item.fromZoneId, toZoneId: dest.zoneId, toTruckId: dest.truckId, pallets: m.pallets, etaMinutes: travelMinutes(truck, dest) });
    }
    const violations = await validateMoves(pool, moves, false);
    if (violations.length) throw new HttpError(422, 'MANUAL_PLAN_INVALID', { violations });
    proposal = { moves, unresolved: [], rationale: moves.map((m) => `${m.bookingId}: ${m.pallets} pal -> ${m.toTruckId} (manual override by ${opts.actor})`), score: 0, planner: 'manual-override' };
  } else {
    proposal = await planRescue({ cargo, candidates, from: truck, now: new Date(), strategy: opts.strategy, ranker: makeOllamaRanker() });
  }

  return withTx(async (c) => {
    const lock = await c.query('SELECT status FROM incidents WHERE id=$1 FOR SHARE', [incidentId]);
    if (lock.rows[0]?.status !== 'OPEN') throw new HttpError(409, 'INCIDENT_NOT_OPEN');
    if (opts.strategy !== 'MANUAL') {
      const same = await c.query(`SELECT * FROM rescue_plans WHERE incident_id=$1 AND status='PROPOSED' AND moves = $2::jsonb LIMIT 1`, [incidentId, JSON.stringify(proposal.moves)]);
      if (same.rows[0]) return same.rows[0]; // identical proposal already on the table: don't clutter the console
    }
    const ins = await c.query(
      `INSERT INTO rescue_plans(incident_id,strategy,planner,moves,unresolved,rationale,score,created_by)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7,$8) RETURNING *`,
      [incidentId, opts.strategy, proposal.planner, JSON.stringify(proposal.moves), JSON.stringify(proposal.unresolved), JSON.stringify(proposal.rationale), proposal.score, opts.actor],
    );
    await audit(c, opts.actor, 'PLAN_PROPOSED', 'rescue_plan', ins.rows[0].id, { incidentId, strategy: opts.strategy, moves: proposal.moves.length, score: proposal.score });
    return ins.rows[0];
  }).then((p) => { notify('plan'); return p; });
}

/* ------------------------------------------------------------------ deterministic validation */

/**
 * THE SAFETY GATE. No plan — heuristic, LLM-assisted or hand-written — moves cargo unless every move
 * satisfies, against the *current* committed state: allocation still active & large enough; destination
 * zone operational, on an ACTIVE truck, same temperature class, same destination hub, and enough free
 * pallets (cumulatively across the plan). With lock=true the rows are FOR UPDATE-locked so the answer
 * stays true until commit.
 */
export async function validateMoves(c: Queryable, moves: Move[], lock: boolean): Promise<string[]> {
  if (moves.length === 0) return ['PLAN_HAS_NO_MOVES'];
  const zoneIds = [...new Set(moves.flatMap((m) => [m.fromZoneId, m.toZoneId]))].sort((a, b) => a - b);
  const allocIds = [...new Set(moves.map((m) => m.allocationId))].sort((a, b) => a - b);
  const zr = await c.query(
    `SELECT z.id, z.temp_class, z.capacity, z.booked, z.operational, t.status AS truck_status, t.destination
       FROM truck_zones z JOIN trucks t ON t.id = z.truck_id WHERE z.id = ANY($1::int[]) ORDER BY z.id ${lock ? 'FOR UPDATE OF z' : ''}`,
    [zoneIds],
  );
  const ar = await c.query(
    `SELECT a.id, a.zone_id, a.pallets, a.status, b.temp_class, b.destination
       FROM allocations a JOIN bookings b ON b.id = a.booking_id WHERE a.id = ANY($1::int[]) ORDER BY a.id ${lock ? 'FOR UPDATE OF a' : ''}`,
    [allocIds],
  );
  const zmap = new Map<number, any>(zr.rows.map((r: any) => [r.id, r]));
  const amap = new Map<number, any>(ar.rows.map((r: any) => [r.id, r]));
  const outOf = new Map<number, number>();
  const into = new Map<number, number>();
  const v: string[] = [];

  for (const m of moves) {
    const a = amap.get(m.allocationId);
    const dz = zmap.get(m.toZoneId);
    if (!a) { v.push(`ALLOCATION_${m.allocationId}_NOT_FOUND`); continue; }
    if (!dz) { v.push(`ZONE_${m.toZoneId}_NOT_FOUND`); continue; }
    if (a.status !== 'ACTIVE') v.push(`ALLOCATION_${a.id}_NO_LONGER_ACTIVE`);
    if (a.zone_id !== m.fromZoneId) v.push(`ALLOCATION_${a.id}_NOT_IN_ZONE_${m.fromZoneId}`);
    if (m.toZoneId === m.fromZoneId) v.push(`ALLOCATION_${a.id}_MOVE_TO_SAME_ZONE`);
    if (!dz.operational) v.push(`ZONE_${dz.id}_NOT_OPERATIONAL`);
    if (dz.truck_status !== 'ACTIVE') v.push(`ZONE_${dz.id}_TRUCK_${dz.truck_status}`);
    if (dz.temp_class !== a.temp_class) v.push(`TEMPERATURE_MISMATCH_${a.temp_class}_VS_${dz.temp_class}`);
    if (dz.destination !== a.destination) v.push(`DESTINATION_MISMATCH_ZONE_${dz.id}`);
    outOf.set(a.id, (outOf.get(a.id) ?? 0) + m.pallets);
    into.set(dz.id, (into.get(dz.id) ?? 0) + m.pallets);
  }
  for (const [id, n] of outOf) { const a = amap.get(id); if (a && n > a.pallets) v.push(`ALLOCATION_${id}_ONLY_HAS_${a.pallets}_PALLETS`); }
  for (const [id, n] of into) { const z = zmap.get(id); if (z && n > z.capacity - z.booked) v.push(`ZONE_${id}_ONLY_${z.capacity - z.booked}_FREE`); }
  return [...new Set(v)];
}

/* ------------------------------------------------------------------ approval (dispatcher conflicts) */

/**
 * Two managers approving competing plans in the same second:
 *   - Both transactions start with `SELECT .. FROM incidents FOR UPDATE`, so they run strictly one after the other.
 *   - The winner executes, marks the incident's other PROPOSED plans SUPERSEDED and commits; the loser then
 *     wakes up, sees the plan is no longer PROPOSED and gets a 409 naming the winner. No double dispatch.
 *   - expectedVersion adds optimistic concurrency (reject a decision made on a stale screen).
 *   - The audit row is written in the same tx, so the trail can never diverge from reality.
 */
export async function approvePlan(planId: number, actor: string, expectedVersion?: number) {
  const pre = await pool.query('SELECT incident_id FROM rescue_plans WHERE id=$1', [planId]);
  if (!pre.rows[0]) throw new HttpError(404, 'PLAN_NOT_FOUND');
  const incidentId: number = pre.rows[0].incident_id;

  const out = await withTx(async (c: Tx) => {
    const inc = (await c.query('SELECT * FROM incidents WHERE id=$1 FOR UPDATE', [incidentId])).rows[0];
    const plan = (await c.query('SELECT * FROM rescue_plans WHERE id=$1 FOR UPDATE', [planId])).rows[0];

    if (plan.status !== 'PROPOSED') {
      const winner = (await c.query(`SELECT id, decided_by, decided_at FROM rescue_plans WHERE incident_id=$1 AND status='EXECUTED' ORDER BY id LIMIT 1`, [incidentId])).rows[0] ?? null;
      throw new HttpError(409, 'PLAN_NOT_PROPOSED', { planStatus: plan.status, executedPlan: winner, message: 'Another dispatcher decision was committed first; nothing was dispatched by this request.' });
    }
    if (expectedVersion !== undefined && expectedVersion !== plan.version) {
      throw new HttpError(409, 'VERSION_CONFLICT', { expectedVersion, currentVersion: plan.version });
    }
    if (inc.status !== 'OPEN') throw new HttpError(409, 'INCIDENT_NOT_OPEN', { status: inc.status });

    const moves: Move[] = plan.moves;
    const violations = await validateMoves(c, moves, true);
    if (violations.length) {
      await c.query(`UPDATE rescue_plans SET status='STALE', version=version+1, decided_by=$2, decided_at=now() WHERE id=$1`, [planId, actor]);
      await audit(c, actor, 'PLAN_REJECTED_BY_VALIDATOR', 'rescue_plan', planId, { violations });
      return { ok: false as const, violations };
    }

    for (const m of moves) {
      const upd = await c.query(
        `UPDATE allocations SET pallets = pallets - $1::int, status = CASE WHEN pallets - $1::int = 0 THEN 'MOVED' ELSE status END
          WHERE id = $2 AND status = 'ACTIVE' AND pallets >= $1::int`,
        [m.pallets, m.allocationId],
      );
      if (upd.rowCount !== 1) throw new HttpError(409, 'ALLOCATION_CHANGED', { allocationId: m.allocationId });
      await c.query('UPDATE truck_zones SET booked = booked - $1 WHERE id = $2', [m.pallets, m.fromZoneId]);
      await c.query('UPDATE truck_zones SET booked = booked + $1 WHERE id = $2', [m.pallets, m.toZoneId]);
      await c.query('INSERT INTO allocations(booking_id, zone_id, pallets) VALUES ($1,$2,$3)', [m.bookingId, m.toZoneId, m.pallets]);
      await c.query(`UPDATE bookings SET status='RELOCATED' WHERE id=$1`, [m.bookingId]);
    }

    await c.query(`UPDATE rescue_plans SET status='EXECUTED', version=version+1, decided_by=$2, decided_at=now() WHERE id=$1`, [planId, actor]);
    await c.query(`UPDATE rescue_plans SET status='SUPERSEDED', version=version+1 WHERE incident_id=$1 AND id<>$2 AND status='PROPOSED'`, [incidentId, planId]);

    const left = await loadAtRisk(c, inc);
    const resolved = left.length === 0;
    if (resolved) await c.query(`UPDATE incidents SET status='RESCUED' WHERE id=$1`, [incidentId]);
    await audit(c, actor, 'PLAN_EXECUTED', 'rescue_plan', planId, { incidentId, moves: moves.map((m) => ({ b: m.bookingId, to: m.toTruckId, p: m.pallets })), incidentResolved: resolved, palletsStillAtRisk: left.reduce((s, k) => s + k.pallets, 0) });
    return { ok: true as const, incidentResolved: resolved, palletsStillAtRisk: left.reduce((s, k) => s + k.pallets, 0) };
  });

  notify('plan-executed');
  if (out.ok) await refreshPlansAfterTopologyChange(incidentId).catch(() => undefined);
  if (!out.ok) throw new HttpError(409, 'PLAN_INVALID_AT_EXECUTION', { violations: out.violations, message: 'Capacity or temperature guarantees no longer hold; plan marked STALE, nothing moved.' });
  return { planId, actor, ...out };
}


/* ------------------------------------------------------------------ keeping open proposals honest */

/**
 * When the fleet changes (new outage, or capacity consumed by an executed plan), PROPOSED plans of OTHER
 * open incidents may no longer satisfy the safety gate. Instead of leaving dead "Approve" buttons that can
 * only fail with 409, invalidate them (audited) and automatically compute fresh plans.
 */
export async function refreshPlansAfterTopologyChange(exceptIncidentId: number): Promise<void> {
  const { rows } = await pool.query(
    `SELECT p.id, p.incident_id, p.moves FROM rescue_plans p JOIN incidents i ON i.id = p.incident_id
      WHERE p.status = 'PROPOSED' AND i.status = 'OPEN' AND i.id <> $1 AND jsonb_array_length(p.moves) > 0 ORDER BY p.id`,
    [exceptIncidentId],
  );
  const affected = new Set<number>();
  for (const p of rows) {
    const violations = await validateMoves(pool, p.moves, false);
    if (violations.length === 0) continue;
    const changed = await withTx(async (c) => {
      const u = await c.query(`UPDATE rescue_plans SET status='STALE', version=version+1 WHERE id=$1 AND status='PROPOSED'`, [p.id]);
      if (u.rowCount) await audit(c, 'rescue-planner', 'PLAN_INVALIDATED_BY_FLEET_CHANGE', 'rescue_plan', p.id, { violations });
      return !!u.rowCount;
    });
    if (changed) affected.add(p.incident_id);
  }
  for (const incidentId of affected) {
    for (const strategy of ['BALANCED', 'FASTEST'] as Strategy[]) {
      await createPlan(incidentId, { strategy, actor: 'rescue-planner' }).catch(() => undefined);
    }
  }
  if (affected.size) notify('plans-refreshed');
}
