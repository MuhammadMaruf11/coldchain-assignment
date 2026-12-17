import { randomUUID } from 'node:crypto';
import { pool } from './db';
import { BookingInput, createBooking } from './booking';
import { IncidentInput, approvePlan, createIncident, createPlan } from './incidents';
import { HttpError } from './util';

/** Read-only, snapshot-consistent invariant check (REPEATABLE READ) — the "no oversell / no partial booking" proof. */
export async function checkInvariants() {
  const c = await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const zones = await c.query(
      `SELECT z.id, z.truck_id, z.temp_class, z.capacity, z.booked, COALESCE(SUM(a.pallets) FILTER (WHERE a.status='ACTIVE'),0)::int AS allocated
         FROM truck_zones z LEFT JOIN allocations a ON a.zone_id = z.id GROUP BY z.id ORDER BY z.id`);
    const bookings = await c.query(
      `SELECT b.id, b.pallets, COALESCE(SUM(a.pallets) FILTER (WHERE a.status='ACTIVE'),0)::int AS allocated
         FROM bookings b LEFT JOIN allocations a ON a.booking_id = b.id GROUP BY b.id
       HAVING b.pallets <> COALESCE(SUM(a.pallets) FILTER (WHERE a.status='ACTIVE'),0)`);
    await c.query('COMMIT');
    const oversold = zones.rows.filter((z: any) => z.booked > z.capacity);
    const drift = zones.rows.filter((z: any) => z.booked !== z.allocated);
    return {
      ok: oversold.length === 0 && drift.length === 0 && bookings.rows.length === 0,
      zonesChecked: zones.rows.length,
      oversoldZones: oversold,
      zoneCounterDrift: drift,
      partiallyBookedShipments: bookings.rows,
    };
  } finally {
    c.release();
  }
}

export async function surge(opts: { requests: number; tempClass: 'FROZEN' | 'CHILLED'; maxPallets: number; duplicateRate: number; origin: string; destination: string }) {
  const run = randomUUID().slice(0, 6);
  const keys: string[] = [];
  const inputs: BookingInput[] = [];
  for (let i = 0; i < opts.requests; i++) {
    if (i > 5 && Math.random() < opts.duplicateRate) {
      const j = Math.floor(Math.random() * i); // an ERP retry of an earlier request
      keys.push(keys[j]); inputs.push(inputs[j]);
    } else {
      keys.push(`surge-${run}-${i}`);
      inputs.push(BookingInput.parse({
        customer: `warehouse-${i % 37}`, tempClass: opts.tempClass, origin: opts.origin, destination: opts.destination,
        pallets: 1 + Math.floor(Math.random() * opts.maxPallets), allowSplit: true,
      }));
    }
  }
  const freeBefore = await freePallets(opts);
  const t0 = Date.now();
  const settled = await Promise.allSettled(inputs.map((inp, i) => createBooking(inp, keys[i])));
  const ms = Date.now() - t0;
  let confirmed = 0, rejected = 0, replays = 0, errors = 0, palletsConfirmed = 0, splitBookings = 0;
  for (const s of settled) {
    if (s.status === 'rejected') { errors++; continue; }
    const r = s.value;
    if (r.replayed) { replays++; continue; }
    if (r.httpStatus === 201) { confirmed++; palletsConfirmed += Number(r.body.pallets); if (r.body.split) splitBookings++; }
    else rejected++;
  }
  return {
    requestsFired: opts.requests, uniqueRequests: new Set(keys).size, confirmed, rejectedNoCapacity: rejected, duplicatesReplayedFromStore: replays, errors,
    splitBookings, palletsConfirmed, freePalletsBefore: freeBefore, freePalletsAfter: await freePallets(opts), durationMs: ms,
    invariants: await checkInvariants(),
  };
}

async function freePallets(o: { tempClass: string; origin: string; destination: string }): Promise<number> {
  const r = await pool.query(
    `SELECT COALESCE(SUM(z.capacity - z.booked),0)::int AS free FROM truck_zones z JOIN trucks t ON t.id=z.truck_id
      WHERE t.origin=$1 AND t.destination=$2 AND t.status='ACTIVE' AND z.operational AND z.temp_class=$3`,
    [o.origin, o.destination, o.tempClass]);
  return r.rows[0].free;
}

export async function alertStorm(truckId: string, type: IncidentInput['type'], count: number) {
  const settled = await Promise.allSettled(
    Array.from({ length: count }, (_, i) => createIncident({ truckId, type, dedupeKey: `storm-${randomUUID().slice(0, 6)}-${i}`, actor: 'iot-gateway' })),
  );
  const ok = settled.filter((s): s is PromiseFulfilledResult<Awaited<ReturnType<typeof createIncident>>> => s.status === 'fulfilled');
  const opened = ok.filter((s) => !s.value.deduped).length;
  return { alertsFired: count, incidentsOpened: opened, duplicatesCollapsed: ok.filter((s) => s.value.deduped).length, errors: settled.length - ok.length, invariants: await checkInvariants() };
}

export async function dispatcherRace(incidentId: number) {
  const load = async () => (await pool.query(`SELECT id, version, strategy FROM rescue_plans WHERE incident_id=$1 AND status='PROPOSED' AND jsonb_array_length(moves) > 0 ORDER BY id`, [incidentId])).rows;
  let plans = await load();
  for (const strategy of ['FASTEST', 'FEWEST_SPLITS'] as const) {
    if (plans.length >= 2) break;
    await createPlan(incidentId, { strategy, actor: 'rescue-planner' }).catch(() => undefined);
    plans = await load();
  }
  if (plans.length < 1) throw new HttpError(409, 'NO_FEASIBLE_PLAN', { message: 'The planner found no automatic rescue for this incident; use a manual override or escalate.' });
  const [a, b = a] = plans; // if only one distinct plan exists, both managers race to approve the SAME plan
  const settled = await Promise.allSettled([approvePlan(a.id, 'ops-manager-A', a.version), approvePlan(b.id, 'ops-manager-B', b.version)]);
  const outcome = settled.map((s, i) => ({
    manager: i === 0 ? 'ops-manager-A' : 'ops-manager-B', planId: i === 0 ? a.id : b.id,
    outcome: s.status === 'fulfilled' ? 'APPROVED_AND_EXECUTED' : (s.reason instanceof HttpError ? `REJECTED:${s.reason.code}` : 'ERROR'),
  }));
  return { outcome, exactlyOneWinner: outcome.filter((o) => o.outcome === 'APPROVED_AND_EXECUTED').length === 1, invariants: await checkInvariants() };
}
