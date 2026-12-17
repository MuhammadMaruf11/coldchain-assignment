import { FastifyInstance } from 'fastify';
import { z, ZodError } from 'zod';
import { pool, withTx } from './db';
import { BookingInput, createBooking } from './booking';
import { IncidentInput, ManualMove, approvePlan, createIncident, createPlan } from './incidents';
import { audit, verifyAuditChain } from './audit';
import { alertStorm, checkInvariants, dispatcherRace, surge } from './simulate';
import { resetAndSeed } from './seed';
import { bus, notify } from './events';
import { HttpError } from './util';

export function registerRoutes(app: FastifyInstance) {
  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.code, ...err.details });
    if (err instanceof ZodError) return reply.status(400).send({ error: 'VALIDATION_ERROR', issues: err.issues });
    if (err?.code === '55P03') return reply.status(503).send({ error: 'LOCK_TIMEOUT_RETRY' });
    if (err?.code === '23505') return reply.status(409).send({ error: 'DUPLICATE', detail: err.detail });
    app.log.error(err);
    return reply.status(err?.statusCode ?? 500).send({ error: 'INTERNAL_ERROR', message: err?.message });
  });

  app.get('/api/health', async () => ({ ok: true, ts: new Date().toISOString() }));

  app.get('/api/state', async () => {
    const trucks = await pool.query(
      `SELECT t.*, COALESCE(json_agg(json_build_object('id',z.id,'tempClass',z.temp_class,'capacity',z.capacity,'booked',z.booked,'operational',z.operational) ORDER BY z.id) FILTER (WHERE z.id IS NOT NULL),'[]') AS zones
         FROM trucks t LEFT JOIN truck_zones z ON z.truck_id = t.id GROUP BY t.id ORDER BY t.id`);
    const bookings = await pool.query(
      `SELECT b.id, b.customer, b.temp_class, b.pallets, b.priority, b.status, b.spoilage_deadline, b.created_at,
              COALESCE(json_agg(json_build_object('truckId',z.truck_id,'zoneId',z.id,'pallets',a.pallets,'status',a.status) ORDER BY a.id) FILTER (WHERE a.id IS NOT NULL),'[]') AS legs
         FROM bookings b LEFT JOIN allocations a ON a.booking_id=b.id LEFT JOIN truck_zones z ON z.id=a.zone_id
        GROUP BY b.id ORDER BY b.created_at DESC, b.id LIMIT 40`);
    const incidents = await pool.query('SELECT * FROM incidents ORDER BY id DESC LIMIT 20');
    const plans = await pool.query('SELECT * FROM rescue_plans ORDER BY id DESC LIMIT 60');
    return {
      trucks: trucks.rows, bookings: bookings.rows,
      incidents: incidents.rows.map((i: any) => ({ ...i, plans: plans.rows.filter((p: any) => p.incident_id === i.id).sort((a: any, b: any) => a.id - b.id) })),
    };
  });

  app.post('/api/bookings', async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 120) throw new HttpError(400, 'IDEMPOTENCY_KEY_HEADER_REQUIRED', { hint: 'Send Idempotency-Key: <8-120 chars>' });
    const input = BookingInput.parse(req.body);
    const r = await createBooking(input, key);
    return reply.status(r.httpStatus).header('Idempotent-Replayed', String(r.replayed)).send(r.body);
  });

  app.post('/api/incidents', async (req, reply) => {
    const body = IncidentInput.parse({ ...(req.body as object), dedupeKey: (req.body as any)?.dedupeKey ?? (req.headers['idempotency-key'] as string | undefined) });
    const r = await createIncident(body);
    return reply.status(r.deduped ? 200 : 201).send(r);
  });

  app.post('/api/incidents/:id/plans', async (req, reply) => {
    const id = z.coerce.number().int().parse((req.params as any).id);
    const body = z.object({
      strategy: z.enum(['BALANCED', 'FASTEST', 'FEWEST_SPLITS', 'MANUAL']).default('BALANCED'),
      actor: z.string().default('dispatcher'),
      moves: z.array(ManualMove).optional(),
    }).parse(req.body ?? {});
    return reply.status(201).send(await createPlan(id, { strategy: body.strategy, actor: body.actor, manualMoves: body.moves }));
  });

  app.post('/api/rescue-plans/:id/approve', async (req) => {
    const id = z.coerce.number().int().parse((req.params as any).id);
    const body = z.object({ actor: z.string().min(1).default('dispatcher'), expectedVersion: z.number().int().optional() }).parse(req.body ?? {});
    return approvePlan(id, body.actor, body.expectedVersion);
  });

  app.get('/api/invariants', async () => checkInvariants());
  app.get('/api/audit', async (req) => {
    const limit = z.coerce.number().int().min(1).max(200).default(30).parse((req.query as any).limit ?? 30);
    return (await pool.query('SELECT seq, ts, actor, action, entity, entity_id, payload, hash FROM audit_log ORDER BY seq DESC LIMIT $1', [limit])).rows;
  });
  app.get('/api/audit/verify', async () => verifyAuditChain());

  app.post('/api/simulate/surge', async (req) => {
    const b = z.object({
      requests: z.number().int().min(1).max(1000).default(200), tempClass: z.enum(['FROZEN', 'CHILLED']).default('FROZEN'),
      maxPallets: z.number().int().min(1).max(20).default(6), duplicateRate: z.number().min(0).max(0.9).default(0.3),
      origin: z.string().default('DHK'), destination: z.string().default('CTG'),
    }).parse(req.body ?? {});
    const r = await surge(b);
    notify('surge');
    return r;
  });
  app.post('/api/simulate/alert-storm', async (req) => {
    const b = z.object({ truckId: z.string().default('CC-101'), type: z.enum(['COOLING_FAILURE', 'BREAKDOWN', 'DELAY']).default('COOLING_FAILURE'), count: z.number().int().min(1).max(200).default(50) }).parse(req.body ?? {});
    const r = await alertStorm(b.truckId, b.type, b.count);
    notify('incident');
    return r;
  });
  app.post('/api/simulate/dispatcher-race', async (req) => {
    const b = z.object({ incidentId: z.number().int() }).parse(req.body ?? {});
    const r = await dispatcherRace(b.incidentId);
    notify('plan-executed');
    return r;
  });

  app.post('/api/admin/reset', async () => {
    await withTx(async (c) => { await resetAndSeed(c); await audit(c, 'admin', 'SYSTEM_RESET', 'system', 'demo', {}); });
    notify('reset');
    return { ok: true };
  });

  app.get('/api/events', (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    reply.raw.write('retry: 2000\n\n');
    const on = (e: unknown) => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    bus.on('change', on);
    const keepAlive = setInterval(() => reply.raw.write(': ka\n\n'), 15_000);
    req.raw.on('close', () => { bus.off('change', on); clearInterval(keepAlive); });
  });
}
