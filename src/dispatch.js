// Dispatch worker. Jobs come from a Redis queue; all decisions are made
// inside Postgres transactions so that parallel workers stay safe.
import { redis, newRedis } from './redis.js';
import { pool, tx, newId } from './db.js';
import { config } from './config.js';
import { conflict, notFound } from './errors.js';
import { nearbyRiders, removeOfflineRiders } from './locations.js';
import { orderChanged, restoreCache } from './tracking.js';

const QUEUE = 'queue:dispatch';

// The sweeper only queries Postgres while there may be work. An idle app then
// lets a serverless database (such as Neon's free plan) go to sleep.
let awake = true;
export const enqueue = async (orderId) => {
  awake = true;
  const result = await redis.lpush(QUEUE, orderId);
  console.log('DISPATCH QUEUED:', orderId, 'Queue length:', result);
  return result;
};
// Bonus: batching. Put a rider who is already collecting a nearby-drop order from
// the same restaurant first, if that costs at most 1 km over the nearest rider.
async function preferBatch(db, order, riders) {
  if (!config.batching || riders.length < 2) return riders;
  const { rows } = await db.query(
    `SELECT rider_id FROM orders
     WHERE status = 'READY' AND rider_id IS NOT NULL AND restaurant_id = $1
       AND abs(drop_lat - $2) < 0.018 AND abs(drop_lng - $3) < 0.018`,
    [order.restaurant_id, order.drop_lat, order.drop_lng]);
  const collecting = new Set(rows.map((r) => r.rider_id));
  const batch = riders.find((r) => collecting.has(r.id) && r.km <= riders[0].km + 1);
  return batch ? [batch, ...riders.filter((r) => r !== batch)] : riders;
}

// Offer one READY order to the nearest free rider. Safe to call repeatedly.
export async function dispatchOrder(orderId) {
  return tx(async (db) => {
    const { rows } = await db.query('SELECT * FROM orders WHERE id = $1 FOR NO KEY UPDATE', [orderId]);
    const order = rows[0];
    if (!order || order.status !== 'READY' || order.rider_id) return null;
    const pending = await db.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    if (pending.rowCount) return null;

    // Do not ask a rider again for a minute after they let an offer expire.
    const tried = await db.query(
      `SELECT rider_id FROM offers WHERE order_id = $1 AND created_at > now() - interval '60 seconds'`, [orderId]);
    const skip = new Set(tried.rows.map((r) => r.rider_id));

    let riders = await nearbyRiders({ lat: order.pickup_lat, lng: order.pickup_lng });
    console.log('DISPATCH RIDERS FOUND:', riders.length, riders.map(r => r.id));
    riders = await preferBatch(db, order, riders.filter((r) => !skip.has(r.id)));

    for (const { id } of riders) {
      // Lock the rider. SKIP LOCKED: if another worker is using them, try the next one.
      const rider = (await db.query(
        `SELECT capacity, active_orders FROM users WHERE id = $1 AND role = 'rider'
         FOR NO KEY UPDATE SKIP LOCKED`, [id])).rows[0];
      if (!rider) continue;
      const waiting = await db.query(
        `SELECT count(*)::int AS n FROM offers WHERE rider_id = $1 AND status = 'PENDING'`, [id]);
      if (rider.active_orders + waiting.rows[0].n >= rider.capacity) continue;

      const offerId = newId('off');
      await db.query(
        `INSERT INTO offers (id, order_id, rider_id, status, expires_at)
         VALUES ($1,$2,$3,'PENDING', now() + make_interval(secs => $4))`,
        [offerId, orderId, id, config.offerTtlSec]);
      return { offerId, riderId: id };
    }
    return null; // nobody free: the sweeper will queue it again
  });
}

export async function acceptOffer(offerId, riderId) {
  const result = await tx(async (db) => {
    const found = await db.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
    if (!found.rowCount) throw notFound('Offer');
    const orderId = found.rows[0].order_id;

    // Same lock order everywhere (order first, then rider) avoids deadlocks.
    const order = (await db.query('SELECT * FROM orders WHERE id = $1 FOR NO KEY UPDATE', [orderId])).rows[0];
    // clock_timestamp() is the time now, not the time this transaction began.
    const offer = (await db.query(
      'SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1', [offerId])).rows[0];

    if (offer.status === 'ACCEPTED' && order.rider_id === riderId) return { orderId, changed: false };
    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.late)) {
      throw conflict('OFFER_EXPIRED', 'This offer has expired');
    }
    if (offer.status !== 'PENDING' || order.status !== 'READY' || order.rider_id) {
      throw conflict('OFFER_UNAVAILABLE', 'This offer is no longer available');
    }

    // Check and increment in one statement: capacity can never be exceeded.
    const slot = await db.query(
      'UPDATE users SET active_orders = active_orders + 1 WHERE id = $1 AND active_orders < capacity', [riderId]);
    if (!slot.rowCount) throw conflict('RIDER_AT_CAPACITY', 'You are already carrying the maximum number of orders');

    await db.query(`UPDATE orders SET rider_id = $2 WHERE id = $1`, [orderId, riderId]);
    await db.query(`UPDATE offers SET status = 'ACCEPTED' WHERE id = $1`, [offerId]);
    await db.query(`INSERT INTO order_events (order_id, event) VALUES ($1,'RIDER_ASSIGNED')`, [orderId]);
    return { orderId, changed: true };
  });

  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [result.orderId]);
  if (result.changed) await orderChanged(rows[0]);
  return rows[0];
}

// Expires old offers and re-queues orders still waiting.
// It also recovers any job lost if the process or Redis restarts.
export async function sweep() {
  await pool.query(`UPDATE offers SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at <= now()`);
  const { rows } = await pool.query(
    `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     ORDER BY created_at LIMIT 500`);
     console.log('DISPATCH SWEEP:', {
       readyOrders: rows.length,
       queueLength: await redis.llen(QUEUE)
     });
  if (rows.length && (await redis.llen(QUEUE)) === 0) {
    await redis.lpush(QUEUE, ...rows.map((r) => r.id));
  }
  const open = await pool.query(`SELECT 1 FROM offers WHERE status = 'PENDING' LIMIT 1`);
  return rows.length > 0 || open.rowCount > 0; // is there still work to watch?
}
export function startWorker({ concurrency = 4 } = {}) {
  let running = true;

  console.log('DISPATCH WORKER STARTED. Concurrency:', concurrency);

  async function consume(connection) {
    while (running) {
          try {
        const job = await connection.brpop(QUEUE, 1); // waits up to 1 second
        if (job) {
          awake = true;
          await dispatchOrder(job[1]);
        }
      } catch (err) {
        if (running) console.error('dispatch failed:', err.message);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  const connections = [];
  const loops = Array.from({ length: concurrency }, () => {
    connections.push(newRedis());
    return consume(connections.at(-1));
  });

  let sweeping = false;
  let ticks = 0;
  const timer = setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      await removeOfflineRiders(); // Redis only
      if (awake) {
        awake = false; // a new job arriving during the sweep sets it back to true
        if (await sweep()) awake = true;
        if (ticks++ % 30 === 0) { // rebuild the tracking cache in case Redis restarted
          const { rows } = await pool.query(
            `SELECT * FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP')`);
          await restoreCache(rows);

        }
      }
    } catch (err) {
      awake = true; // try again next second
      console.error('sweep failed:', err.message);
    } finally {
      sweeping = false;
    }
  }, 1000);

  return async function stop() {
    running = false;
    clearInterval(timer);
    await Promise.all(loops);
    connections.forEach((c) => c.disconnect());
  };
}
