// Entry point: one process runs the API, the realtime gateway and the dispatch worker.
import { createApp } from './app.js';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { redis } from './redis.js';
import { seed } from './seed.js';
import { startWorker } from './dispatch.js';
import { closeSubscriber } from './tracking.js';

await migrate();
await seed();
const stopWorker = startWorker();
const server = createApp().listen(config.port, () => console.log(`Tomato Live on port ${config.port}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    server.close();
    server.closeAllConnections();
    await stopWorker();
    closeSubscriber();
    redis.disconnect();
    await pool.end();
  });
}
