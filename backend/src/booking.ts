import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTx } from './db';
import { audit } from './audit';
import { notify } from './events';
import { HttpError, canonical, sha256 } from './util';

export const BookingInput = z.object({
  customer: z.string().min(1).max(80),
  tempClass: z.enum(['FROZEN', 'CHILLED']),
  pallets: z.number().int().min(1).max(60),
  origin: z.string().min(2).max(8).default('DHK'),
  destination: z.string().min(2).max(8).default('CTG'),
  priority: z.enum(['STANDARD', 'HIGH_VALUE_MEDICAL']).default('STANDARD'),
  spoilageHours: z.number().min(1).max(240).default(48),
  allowSplit: z.boolean().default(true),
  /** Chaos hook for the demo/tests: throw after N legs were written to prove atomic rollback. */
  chaosFailAfterLegs: z.number().int().min(1).optional(),
});
export type BookingInput = z.infer<typeof BookingInput>;

export interface BookingResult { httpStatus: number; body: Record<string, unknown>; replayed: boolean }

interface Leg { zoneId: number; truckId: string; pallets: number }

/**
 * ATOMIC SPLIT BOOKING.
 *
 *  1. Claim the idempotency key (INSERT .. ON CONFLICT DO NOTHING). A concurrent duplicate blocks here
 *     until the first request commits, then replays the stored response -> exactly-once effect.
 *  2. Lock every candidate zone row with SELECT .. FOR UPDATE ORDER BY id. Consistent lock order =>
 *     no deadlocks between multi-zone bookings. Waiters re-evaluate `free > 0` against the committed row.
 *  3. Decide the whole placement in memory (best-fit single truck, else greedy split). If total free
 *     < requested, nothing is written. All legs are written in the SAME transaction: all-or-nothing.
 *  4. CHECK (booked <= capacity) is the DB-level backstop against overselling.
 */
export async function createBooking(input: BookingInput, idemKey: string): Promise<BookingResult> {
  const requestHash = sha256(canonical(input));

  const result = await withTx(async (c): Promise<BookingResult> => {
    const claim = await c.query(
      `INSERT INTO idempotency_keys(key, scope, request_hash) VALUES ($1,'booking',$2) ON CONFLICT (key) DO NOTHING RETURNING key`,
      [idemKey, requestHash],
    );
    if (claim.rowCount === 0) {
      const { rows } = await c.query('SELECT request_hash, response, status_code FROM idempotency_keys WHERE key=$1', [idemKey]);
      const prior = rows[0];
      if (prior.request_hash !== requestHash) {
        return { httpStatus: 422, replayed: false, body: { error: 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST' } };
      }
      return { httpStatus: prior.status_code, body: { ...prior.response, idempotentReplay: true }, replayed: true };
    }

    const store = async (httpStatus: number, body: Record<string, unknown>): Promise<BookingResult> => {
      await c.query('UPDATE idempotency_keys SET response=$2::jsonb, status_code=$3 WHERE key=$1', [idemKey, JSON.stringify(body), httpStatus]);
      return { httpStatus, body, replayed: false };
    };

    const { rows: zones } = await c.query(
      `SELECT z.id AS "zoneId", z.truck_id AS "truckId", (z.capacity - z.booked) AS free
         FROM truck_zones z JOIN trucks t ON t.id = z.truck_id
        WHERE t.origin = $1 AND t.destination = $2 AND t.status = 'ACTIVE'
          AND z.temp_class = $3 AND z.operational AND z.capacity - z.booked > 0
        ORDER BY z.id
          FOR UPDATE OF z`,
      [input.origin, input.destination, input.tempClass],
    );

    const totalFree = zones.reduce((s: number, z: any) => s + Number(z.free), 0);
    if (totalFree < input.pallets) {
      return store(409, { error: 'INSUFFICIENT_CAPACITY', requested: input.pallets, available: totalFree });
    }

    const legs: Leg[] = [];
    const bestFit = zones.filter((z: any) => z.free >= input.pallets).sort((a: any, b: any) => a.free - b.free || a.zoneId - b.zoneId)[0];
    if (bestFit) {
      legs.push({ zoneId: bestFit.zoneId, truckId: bestFit.truckId, pallets: input.pallets });
    } else if (!input.allowSplit) {
      return store(409, { error: 'NO_SINGLE_TRUCK_FITS', requested: input.pallets, largestFree: Math.max(...zones.map((z: any) => z.free)) });
    } else {
      let remaining = input.pallets;
      for (const z of [...zones].sort((a: any, b: any) => b.free - a.free || a.zoneId - b.zoneId)) {
        const take = Math.min(remaining, z.free);
        legs.push({ zoneId: z.zoneId, truckId: z.truckId, pallets: take });
        remaining -= take;
        if (remaining === 0) break;
      }
    }

    const bookingId = `BK-${randomUUID().slice(0, 8).toUpperCase()}`;
    await c.query(
      `INSERT INTO bookings(id,customer,temp_class,pallets,origin,destination,priority,spoilage_deadline)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now() + ($8::numeric * interval '1 hour'))`,
      [bookingId, input.customer, input.tempClass, input.pallets, input.origin, input.destination, input.priority, String(input.spoilageHours)],
    );
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      await c.query('UPDATE truck_zones SET booked = booked + $1 WHERE id = $2', [leg.pallets, leg.zoneId]);
      await c.query('INSERT INTO allocations(booking_id, zone_id, pallets) VALUES ($1,$2,$3)', [bookingId, leg.zoneId, leg.pallets]);
      if (input.chaosFailAfterLegs === i + 1) {
        // Everything written so far (booking + earlier legs + idempotency claim) rolls back together.
        throw new HttpError(500, 'INJECTED_FAILURE', { rolledBack: true, legsWrittenBeforeFailure: i + 1, note: 'Transaction aborted; no partial booking exists.' });
      }
    }

    await audit(c, `partner:${input.customer}`, 'BOOKING_CONFIRMED', 'booking', bookingId, { legs, tempClass: input.tempClass, pallets: input.pallets });
    return store(201, { status: 'CONFIRMED', bookingId, pallets: input.pallets, tempClass: input.tempClass, split: legs.length > 1, legs });
  });

  if (!result.replayed && result.httpStatus === 201) notify('booking');
  return result;
}
