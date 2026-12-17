import { Tx } from './db';

const mins = (m: number) => new Date(Date.now() + m * 60_000);

interface SeedCargo { id: string; customer: string; pallets: number; priority: 'STANDARD' | 'HIGH_VALUE_MEDICAL'; deadlineMin: number }
interface SeedZone { temp: 'FROZEN' | 'CHILLED'; capacity: number; booked: number; cargo?: SeedCargo[] }
interface SeedTruck { id: string; plate: string; origin: string; destination: string; lat: number; lng: number; eta: number; zones: SeedZone[] }

// Realistic Dhaka -> Chattogram corridor (CC-101 is the truck you'll "break" in the demo).
const TRUCKS: SeedTruck[] = [
  { id: 'CC-101', plate: 'DHK-METRO-11-2101', origin: 'DHK', destination: 'CTG', lat: 23.46, lng: 91.18, eta: 150, zones: [
    { temp: 'FROZEN', capacity: 12, booked: 8, cargo: [
      { id: 'BK-SEED-VAX', customer: 'Square Pharma (vaccines)', pallets: 5, priority: 'HIGH_VALUE_MEDICAL', deadlineMin: 90 },
      { id: 'BK-SEED-SEA', customer: 'Bay Seafood Exports', pallets: 3, priority: 'STANDARD', deadlineMin: 360 } ] },
    { temp: 'CHILLED', capacity: 12, booked: 9, cargo: [
      { id: 'BK-SEED-INS', customer: 'Incepta (insulin)', pallets: 4, priority: 'HIGH_VALUE_MEDICAL', deadlineMin: 120 },
      { id: 'BK-SEED-DRY', customer: 'Aarong Dairy', pallets: 5, priority: 'STANDARD', deadlineMin: 480 } ] } ] },
  { id: 'CC-102', plate: 'DHK-METRO-11-2102', origin: 'DHK', destination: 'CTG', lat: 23.62, lng: 90.9, eta: 200, zones: [
    { temp: 'FROZEN', capacity: 10, booked: 2 }, { temp: 'CHILLED', capacity: 10, booked: 3 } ] },
  { id: 'CC-103', plate: 'DHK-METRO-11-2103', origin: 'DHK', destination: 'CTG', lat: 23.3, lng: 91.3, eta: 110, zones: [
    { temp: 'FROZEN', capacity: 8, booked: 6 }, { temp: 'CHILLED', capacity: 14, booked: 4 } ] },
  { id: 'CC-104', plate: 'DHK-METRO-11-2104', origin: 'DHK', destination: 'CTG', lat: 23.75, lng: 90.5, eta: 300, zones: [
    { temp: 'FROZEN', capacity: 16, booked: 0 }, { temp: 'CHILLED', capacity: 16, booked: 5 } ] },
  { id: 'CC-201', plate: 'DHK-METRO-11-2201', origin: 'DHK', destination: 'SYL', lat: 23.9, lng: 90.7, eta: 240, zones: [
    { temp: 'FROZEN', capacity: 10, booked: 1 }, { temp: 'CHILLED', capacity: 10, booked: 2 } ] },
];

/** Inserts demo data. Every zone's `booked` equals the sum of its ACTIVE allocations (filler bookings cover the rest). */
export async function seed(c: Tx): Promise<void> {
  for (const t of TRUCKS) {
    await c.query(`INSERT INTO trucks(id,plate,origin,destination,lat,lng,eta_minutes) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [t.id, t.plate, t.origin, t.destination, t.lat, t.lng, t.eta]);
    for (const z of t.zones) {
      const zr = await c.query(`INSERT INTO truck_zones(truck_id,temp_class,capacity,booked) VALUES ($1,$2,$3,$4) RETURNING id`,
        [t.id, z.temp, z.capacity, z.booked]);
      const zoneId: number = zr.rows[0].id;
      let allocated = 0;
      for (const k of z.cargo ?? []) {
        await insertBooking(c, k.id, k.customer, z.temp, k.pallets, t.origin, t.destination, k.priority, mins(k.deadlineMin), zoneId);
        allocated += k.pallets;
      }
      if (z.booked > allocated) {
        await insertBooking(c, `BK-FILL-${zoneId}`, 'Existing customers (aggregate)', z.temp, z.booked - allocated, t.origin, t.destination, 'STANDARD', mins(24 * 60), zoneId);
      }
    }
  }
}

async function insertBooking(c: Tx, id: string, customer: string, temp: string, pallets: number, origin: string, dest: string, priority: string, deadline: Date, zoneId: number) {
  await c.query(`INSERT INTO bookings(id,customer,temp_class,pallets,origin,destination,priority,spoilage_deadline) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, customer, temp, pallets, origin, dest, priority, deadline]);
  await c.query(`INSERT INTO allocations(booking_id,zone_id,pallets) VALUES ($1,$2,$3)`, [id, zoneId, pallets]);
}

export async function resetAndSeed(c: Tx): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock(727001)');
  await c.query('TRUNCATE audit_log, rescue_plans, incidents, idempotency_keys, allocations, bookings, truck_zones, trucks RESTART IDENTITY CASCADE');
  await seed(c);
}
