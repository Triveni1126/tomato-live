import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import swaggerUi from 'swagger-ui-express';
import { config } from './config.js';
import { pool } from './db.js';
import { redis } from './redis.js';
import { ApiError, errorHandler } from './errors.js';
import { openapi } from './openapi.js';
import { router as authRoutes } from './routes/auth.js';
import { router as orderRoutes } from './routes/orders.js';
import { router as riderRoutes } from './routes/riders.js';
import { router as paymentRoutes } from './routes/payments.js';
import { router as supportRoutes } from './routes/support.js';
import { router as evalRoutes } from './routes/eval.js';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp() {
  const app = express();
  app.set('trust proxy', 1); // real client IP behind the host's proxy
  app.disable('x-powered-by');

  app.use('/api/payments', paymentRoutes); // before express.json(): needs the raw body
  app.use(express.json({ limit: '100kb' }));

  app.use(express.static(publicDir));
  app.get('/', (req, res) => res.json({ service: 'Tomato Live', docs: '/docs', health: '/health' }));
  app.get('/health', async (req, res) => {
    await Promise.all([pool.query('SELECT 1'), redis.ping()]);
    res.json({ ok: true });
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));

  app.use('/api/auth', authRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/riders', riderRoutes);
  if (config.enableEval) app.use('/api/eval', evalRoutes);
  app.use('/api', supportRoutes);

  app.use(() => { throw new ApiError(404, 'NOT_FOUND', 'No such route'); });
  app.use(errorHandler);
  return app;
}


