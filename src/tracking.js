// Realtime gateway. Changes are published to Redis; each open SSE connection
// receives them. A ping is served entirely from Redis, with no SQL query.
import { redis, newRedis } from './redis.js';
import { etaSeconds } from './geo.js';
import { getLocation } from './locations.js';

const channel = (orderId) => `order:${orderId}`;
const cacheKey = (orderId) => `track:${orderId}`;
const riderKey = (riderId) => `rider:${riderId}:orders`;
const TERMINAL = ['DELIVERED', 'CANCELLED'];

const publish = (orderId, event, data) =>
  redis.publish(channel(orderId), JSON.stringify({ event, data }));

// The small copy of an order that ETA calculation needs.
const snapshot = (row) => ({
  status: row.status,
  rider_id: row.rider_id,
  pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
  drop: { lat: row.drop_lat, lng: row.drop_lng },
  preparingSince: row.accepted_at ? new Date(row.accepted_at).getTime() : null,
});

export async function etaFor(row) {
  const rider = row.rider_id ? await getLocation(row.rider_id) : null;
  return etaSeconds(snapshot(row), rider);
}

async function cacheOrder(row) {
  if (TERMINAL.includes(row.status)) {
    await redis.del(cacheKey(row.id));
    if (row.rider_id) await redis.srem(riderKey(row.rider_id), row.id);
    return;
  }
  await redis.set(cacheKey(row.id), JSON.stringify(snapshot(row)), 'EX', 86400);
  if (row.rider_id) await redis.sadd(riderKey(row.rider_id), row.id);
}

// Call after every committed change to an order.
export async function orderChanged(row) {
  await cacheOrder(row);
  await publish(row.id, 'status', {
    order_id: row.id, status: row.status, rider_id: row.rider_id, eta_seconds: await etaFor(row),
  });
}

export const restoreCache = (rows) => Promise.all(rows.map(cacheOrder));

export async function riderMoved(riderId, location) {
  for (const orderId of await redis.smembers(riderKey(riderId))) {
    const cached = await redis.get(cacheKey(orderId));
    if (!cached) continue;
    await publish(orderId, 'location', {
      order_id: orderId, rider_id: riderId, ...location,
      eta_seconds: etaSeconds(JSON.parse(cached), location),
    });
  }
}

// ---- Server-Sent Events ----
const listeners = new Map(); // channel -> Set of open responses
let subscriber;

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  if (event !== 'location' && TERMINAL.includes(data.status)) res.end();
}

function startSubscriber() {
  subscriber = newRedis();
  subscriber.on('message', (ch, message) => {
    const { event, data } = JSON.parse(message);
    for (const res of listeners.get(ch) ?? []) if (!res.writableEnded) send(res, event, data);
  });
}

// `load` re-reads the order, so nothing is lost between subscribing and the first event.
export async function stream(req, res, orderId, load) {
  if (!subscriber) startSubscriber();
  const ch = channel(orderId);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (!listeners.has(ch)) listeners.set(ch, new Set());
  listeners.get(ch).add(res);

  const heartbeat = setInterval(() => res.writableEnded || res.write(': ping\n\n'), 15000);
  res.on('close', () => {
    clearInterval(heartbeat);
    const set = listeners.get(ch);
    set?.delete(res);
    if (set && !set.size) {
      listeners.delete(ch);
      subscriber.unsubscribe(ch).catch(() => {});
    }
  });

  await subscriber.subscribe(ch);
  const row = await load();
  const rider = row.rider_id ? await getLocation(row.rider_id) : null;
  send(res, 'snapshot', {
    order_id: row.id, status: row.status, rider_id: row.rider_id,
    rider_location: rider, eta_seconds: etaSeconds(snapshot(row), rider),
  });
}

export function closeSubscriber() {
  subscriber?.disconnect();
  subscriber = undefined;
}
