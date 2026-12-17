/**
 * End-to-end concurrency tests against a RUNNING stack (real HTTP, real Postgres).
 *   docker compose up --build -d
 *   docker compose --profile test run --rm tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:8080';

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const book = (pallets: number, key: string, extra: object = {}) =>
  call('POST', '/api/bookings', { customer: 'e2e', tempClass: 'FROZEN', pallets, origin: 'DHK', destination: 'CTG', ...extra }, { 'Idempotency-Key': key });
const invariants = async () => (await call('GET', '/api/invariants')).body;

test.beforeEach(async () => { await call('POST', '/api/admin/reset'); });

test('flash surge never oversells and never partially books', async () => {
  const before = (await call('GET', '/api/state')).body.trucks.filter((t: any) => t.destination === 'CTG' && t.status === 'ACTIVE')
    .flatMap((t: any) => t.zones).filter((z: any) => z.tempClass === 'FROZEN').reduce((s: number, z: any) => s + z.capacity - z.booked, 0);
  const results = await Promise.all(Array.from({ length: 120 }, (_, i) => book(1 + (i % 5), `surge-${randomUUID()}`)));
  const confirmed = results.filter((r) => r.status === 201).reduce((s, r) => s + r.body.pallets, 0);
  assert.ok(confirmed <= before, `confirmed ${confirmed} must be <= free ${before}`);
  assert.equal(confirmed >= before - 4, true, 'capacity should be (almost) fully used');
  assert.ok(results.every((r) => r.status === 201 || r.status === 409));
  assert.equal((await invariants()).ok, true);
});

test('same Idempotency-Key fired 25x concurrently creates exactly one booking', async () => {
  const key = `dup-${randomUUID()}`;
  const results = await Promise.all(Array.from({ length: 25 }, () => book(3, key)));
  assert.equal(new Set(results.map((r) => r.body.bookingId)).size, 1);
  assert.equal(results.filter((r) => !r.body.idempotentReplay).length, 1);
  assert.equal((await invariants()).ok, true);
});

test('same key with a different payload is rejected (422)', async () => {
  const key = `reuse-${randomUUID()}`;
  assert.equal((await book(2, key)).status, 201);
  assert.equal((await book(3, key)).status, 422);
});

test('injected failure mid-split rolls back everything', async () => {
  const state = () => call('GET', '/api/state').then((r) => r.body);
  const before = (await state()).trucks.map((t: any) => t.zones.map((z: any) => z.booked));
  const r = await book(20, `chaos-${randomUUID()}`, { chaosFailAfterLegs: 1 }); // 20 pallets > largest single zone (16) => split across trucks
  assert.equal(r.status, 500);
  assert.equal(r.body.rolledBack, true);
  assert.deepEqual((await state()).trucks.map((t: any) => t.zones.map((z: any) => z.booked)), before);
  assert.equal((await invariants()).ok, true);
});

test('IoT alert storm collapses into a single incident', async () => {
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => call('POST', '/api/incidents', { truckId: 'CC-101', type: 'COOLING_FAILURE', dedupeKey: `s-${randomUUID()}-${i}` })));
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results.filter((r) => r.status === 200).length, 29);
});

test('two managers approving competing plans: exactly one wins, no double dispatch', async () => {
  const inc = (await call('POST', '/api/incidents', { truckId: 'CC-101', type: 'BREAKDOWN' })).body;
  assert.ok(inc.plans.length >= 2);
  const race = (await call('POST', '/api/simulate/dispatcher-race', { incidentId: inc.incident.id })).body;
  assert.equal(race.exactlyOneWinner, true);
  assert.equal(race.invariants.ok, true);
  const verify = (await call('GET', '/api/audit/verify')).body;
  assert.equal(verify.ok, true);
});

test('validator refuses a manual override that violates temperature compatibility', async () => {
  const inc = (await call('POST', '/api/incidents', { truckId: 'CC-101', type: 'COOLING_FAILURE', tempClass: 'FROZEN' })).body;
  const state = (await call('GET', '/api/state')).body;
  const chilledZone = state.trucks.find((t: any) => t.id === 'CC-102').zones.find((z: any) => z.tempClass === 'CHILLED').id;
  const frozenBooking = state.bookings.find((b: any) => b.id === 'BK-SEED-VAX');
  assert.ok(frozenBooking && inc.incident.id);
  const r = await call('POST', `/api/incidents/${inc.incident.id}/plans`, { strategy: 'MANUAL', actor: 'ops-manager-A', moves: [{ allocationId: 1, toZoneId: chilledZone, pallets: 5 }] });
  assert.equal(r.status, 422);
});

test('a broken-down truck is never downgraded by a later cooling alert', async () => {
  assert.equal((await call('POST', '/api/incidents', { truckId: 'CC-101', type: 'BREAKDOWN' })).status, 201);
  const r = await call('POST', '/api/incidents', { truckId: 'CC-101', type: 'COOLING_FAILURE' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'TRUCK_ALREADY_BROKEN_DOWN');
  const t = (await call('GET', '/api/state')).body.trucks.find((x: any) => x.id === 'CC-101');
  assert.equal(t.status, 'BROKEN_DOWN');
});

test('a second outage invalidates plans that relied on the failed truck and re-plans automatically', async () => {
  const first = (await call('POST', '/api/incidents', { truckId: 'CC-101', type: 'BREAKDOWN' })).body;
  await call('POST', '/api/incidents', { truckId: 'CC-103', type: 'BREAKDOWN' }); // CC-103 was a rescue target
  const inc = (await call('GET', '/api/state')).body.incidents.find((i: any) => i.id === first.incident.id);
  const proposed = inc.plans.filter((p: any) => p.status === 'PROPOSED');
  assert.ok(inc.plans.some((p: any) => p.status === 'STALE'), 'old plans must be invalidated');
  assert.ok(proposed.every((p: any) => p.moves.every((m: any) => m.toTruckId !== 'CC-103')), 'new plans must avoid CC-103');
  assert.equal((await invariants()).ok, true);
});
