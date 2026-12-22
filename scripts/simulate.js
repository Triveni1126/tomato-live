// Load simulator: 100 moving riders, 200 orders, then checks for double assignment.
// The server needs ENABLE_EVAL=true.   Usage: node scripts/simulate.js http://localhost:3000
import { createHmac, randomUUID } from 'node:crypto';

const base = process.argv[2] || 'http://localhost:3000';
const secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const RIDERS = Number(process.env.RIDERS || 100);
const ORDERS = Number(process.env.ORDERS || 200);
const near = { lat: 13.6288, lng: 79.4192 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok && res.status !== 409) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
  return { ok: res.ok, data };
}

const { data: actors } = await call('POST', '/api/eval/actors', null,
  { riders: RIDERS, restaurants: 10, customers: 50, near, rider_capacity: 2 });

const assigned = new Map(); // order id -> set of riders who were told they got it
const carried = new Map();  // rider id -> orders held now
let delivered = 0, doubles = 0, overloads = 0, running = true;

async function ride(rider) {
  const spot = { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 };
  const mine = carried.set(rider.id, new Set()).get(rider.id);
  let lastPing = 0;
  while (running) {
    if (Date.now() - lastPing >= 5000) {
      spot.lat += (Math.random() - 0.5) * 0.001;
      spot.lng += (Math.random() - 0.5) * 0.001;
      await call('POST', `/api/riders/${rider.id}/location`, rider.token, spot);
      lastPing = Date.now();
    }
    const { data } = await call('GET', `/api/riders/${rider.id}/offers`, rider.token);
    for (const offer of data.offers) {
      const result = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
      if (!result.ok) continue;
      mine.add(offer.order_id);
      const holders = assigned.get(offer.order_id) ?? assigned.set(offer.order_id, new Set()).get(offer.order_id);
      holders.add(rider.id);
      if (holders.size > 1) doubles++;
      if (mine.size > rider.capacity) overloads++;
      deliver(rider, offer.order_id, mine);
    }
    await sleep(1000);
  }
}

async function deliver(rider, orderId, mine) {
  await sleep(2000 + Math.random() * 3000);
  await call('POST', `/api/orders/${orderId}/status`, rider.token, { status: 'PICKED_UP' });
  await sleep(2000 + Math.random() * 3000);
  mine.delete(orderId); // remove first: the server frees the slot during the next call
  await call('POST', `/api/orders/${orderId}/status`, rider.token, { status: 'DELIVERED' });
  delivered++;
}

async function order(i) {
  const customer = actors.customers[i % actors.customers.length];
  const restaurant = actors.restaurants[i % actors.restaurants.length];
  const { data } = await call('POST', '/api/orders', customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Meal', qty: 1, price: 150 }] }, { 'Idempotency-Key': randomUUID() });
  const t = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: data.id, amount: data.total } });
  const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  await call('POST', '/api/payments/webhook', null, raw, { 'X-Signature': `t=${t},v1=${v1}` });
  for (const status of ['ACCEPTED', 'READY']) {
    await call('POST', `/api/orders/${data.id}/status`, restaurant.token, { status });
  }
}

const started = Date.now();
actors.riders.forEach((r) => ride(r).catch((e) => console.error(e.message)));
await sleep(2000);
for (let i = 0; i < ORDERS; i += 10) {
  await Promise.all(Array.from({ length: Math.min(10, ORDERS - i) }, (_, j) => order(i + j)));
  await sleep(1000);
}
while (delivered < ORDERS && Date.now() - started < 240_000) await sleep(1000);
running = false;
console.log({ orders: ORDERS, delivered, doubleAssignments: doubles, capacityViolations: overloads,
  seconds: Math.round((Date.now() - started) / 1000) });
process.exit(delivered === ORDERS && !doubles && !overloads ? 0 : 1);
