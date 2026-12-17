import path from 'node:path';
import fs from 'node:fs';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { migrate, pool, waitForDb, withTx } from './db';
import { registerRoutes } from './routes';
import { resetAndSeed } from './seed';
import { audit } from './audit';

async function main() {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, bodyLimit: 1_000_000 });

  await waitForDb();
  await migrate();
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM trucks');
  if (rows[0].n === 0) {
    await withTx(async (c) => { await resetAndSeed(c); await audit(c, 'system', 'SEEDED', 'system', 'boot', {}); });
    app.log.info('seeded demo fleet');
  }

  registerRoutes(app);

  const publicDir = path.resolve(__dirname, '..', 'public');
  if (fs.existsSync(publicDir)) {
    await app.register(fastifyStatic, { root: publicDir });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.status(404).send({ error: 'NOT_FOUND' });
      return reply.sendFile('index.html');
    });
  }

  const port = Number(process.env.PORT ?? 8080);
  await app.listen({ port, host: '0.0.0.0' });
  const shutdown = async () => { await app.close(); await pool.end(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => { console.error(e); process.exit(1); });
