// Needs a running Postgres and Redis. WARNING: wipes both, so use a test database.
//   TEST_DATABASE_URL=postgres://.../tomato_test TEST_REDIS_URL=redis://localhost:6379/1 npm test
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/tomato_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || 'redis://localhost:6379/1';
process.env.ENABLE_EVAL = 'true';

const { createApp } = await import('../src/app.js');
const { migrate, pool } = await import('../src/db.js');
const { redis } = await import('../src/redis.js');
const { dispatchOrder, startWorker, sweep } = await import('../src/dispatch.js');
const { sign } = await import('../src/routes/payments.js');
const { closeSubscriber } = await import('../src/tracking.js');

let server, base;
const near = { lat: 13.6288, lng: 79.4192 };

before(async () => {
  await migrate();
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  await pool.query('TRUNCATE users, orders, offers, order_events, idempotency_keys, webhook_events CASCADE');
  await redis.flushdb();
});
after(async () => {
  server.close();
  server.closeAllConnections();
  closeSubscriber();
  redis.disconnect();
  await pool.end();
});

async function call(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function actors(riders, capacity = 2, ping = true) {
  const { body } = await call('POST', '/api/eval/actors', {
    body: { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity },
  });
  if (ping) await Promise.all(body.riders.map((r) =>
    call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: near })));
  return { riders: body.riders, restaurant: body.restaurants[0], customer: body.customers[0] };
}

const place = (a, key = crypto.randomUUID(), qty = 1) => call('POST', '/api/orders', {
  token: a.customer.token,
  headers: { 'Idempotency-Key': key },
  body: { restaurant_id: a.restaurant.id, items: [{ name: 'Dosa', qty, price: 80 }] },
});

function pay(order, { id = crypto.randomUUID(), t = Math.floor(Date.now() / 1000), secret, amount = order.total } = {}) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount } });
  return call('POST', '/api/payments/webhook', { body: raw, headers: { 'X-Signature': `t=${t},v1=${sign(t, raw, secret)}` } });
}

const move = (order, actor, status) =>
  call('POST', `/api/orders/${order.id}/status`, { token: actor.token, body: { status } });

async function readyOrder(a) {
  const { body: order } = await place(a);
  await pay(order);
  await move(order, a.restaurant, 'ACCEPTED');
  await move(order, a.restaurant, 'READY');
  return order;
}

const accept = (rider, offer) =>
  call('POST', `/api/riders/${rider.id}/offers/${offer}/accept`, { token: rider.token });
const count = async (sql) => (await pool.query(sql)).rows[0].n;

test('same Idempotency-Key creates one order, even in parallel', async () => {
  const a = await actors(0);
  const results = await Promise.all(Array.from({ length: 10 }, () => place(a, 'same-key')));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal((await place(a, 'same-key', 3)).status, 422);
});

test('state machine and payment rules', async () => {
  const a = await actors(0);
  const { body: order } = await place(a);
  assert.equal((await move(order, a.restaurant, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await move(order, a.restaurant, 'DELIVERED')).body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await pay(order, { secret: 'wrong' })).status, 401);
  assert.equal((await pay(order, { t: 1000 })).status, 401);
  assert.equal((await pay(order, { amount: 1 })).status, 400);
  assert.equal((await pay(order, { id: 'evt_1' })).body.duplicate, false);
  assert.equal((await pay(order, { id: 'evt_1' })).body.duplicate, true);
  assert.equal((await move(order, a.customer, 'ACCEPTED')).status, 403);
  assert.equal((await move(order, a.restaurant, 'ACCEPTED')).status, 200);
  assert.equal((await move(order, a.customer, 'CANCELLED')).status, 403);
});

test('50 parallel dispatches of one order make one offer and one assignment', async () => {
  const a = await actors(5);
  const order = await readyOrder(a);
  await Promise.all(Array.from({ length: 50 }, () => dispatchOrder(order.id)));
  assert.equal(await count('SELECT count(*)::int n FROM offers'), 1);
  const { rows } = await pool.query('SELECT id, rider_id FROM offers');
  const rider = a.riders.find((r) => r.id === rows[0].rider_id);
  const results = await Promise.all(Array.from({ length: 10 }, () => accept(rider, rows[0].id)));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(await count('SELECT active_orders AS n FROM users WHERE active_orders > 0'), 1);
});

test('a rider is never given more than capacity', async () => {
  const a = await actors(1, 2);
  const orders = [];
  for (let i = 0; i < 6; i++) orders.push(await readyOrder(a));
  for (let round = 0; round < 3; round++) {
    await Promise.all(orders.map((o) => dispatchOrder(o.id)));
    const { rows } = await pool.query(`SELECT id FROM offers WHERE status = 'PENDING'`);
    await Promise.all(rows.map((o) => accept(a.riders[0], o.id)));
  }
  assert.equal(await count('SELECT count(*)::int n FROM orders WHERE rider_id IS NOT NULL'), 2);
});

test('late accept is refused and the order moves to the next rider', async () => {
  const a = await actors(2);
  const order = await readyOrder(a);
  const first = await dispatchOrder(order.id);
  await pool.query(`UPDATE offers SET expires_at = now() - interval '1 second'`);
  const rider = a.riders.find((r) => r.id === first.riderId);
  assert.equal((await accept(rider, first.offerId)).body.error.code, 'OFFER_EXPIRED');
  await sweep();
  const second = await dispatchOrder(order.id);
  assert.notEqual(second.riderId, first.riderId);
});

test('silent riders are offline and not offered orders', async () => {
  const a = await actors(1);
  await redis.zadd('riders:seen', Date.now() - 61_000, a.riders[0].id);
  const order = await readyOrder(a);
  assert.equal(await dispatchOrder(order.id), null);
});

test('worker assigns, tracking streams events, support reports the real status', async () => {
  const a = await actors(1);
  const stop = startWorker({ concurrency: 2 });
  try {
    const order = await readyOrder(a);
    const rider = a.riders[0];
    let offer;
    for (let i = 0; i < 50 && !offer; i++) {
      await new Promise((r) => setTimeout(r, 100));
      offer = (await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers[0];
    }
    assert.ok(offer, 'worker should create an offer');

    const controller = new AbortController();
    const res = await fetch(`${base}/api/orders/${order.id}/track?token=${a.customer.token}`, { signal: controller.signal });
    const reader = res.body.getReader();
    let text = '';
    const waitFor = async (needle) => {
      while (!text.includes(needle)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await waitFor('event: snapshot');
    await accept(rider, offer.offer_id);
    await waitFor('event: status');
    await call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat: 13.63, lng: 79.42 } });
    await waitFor('event: location');
    assert.match(text, /eta_seconds/);
    controller.abort();

    const answer = await call('POST', '/api/support/ask', { token: a.customer.token, body: { question: 'why is my order late?' } });
    assert.equal(answer.body.status, 'READY');
    assert.deepEqual(answer.body.tool_calls, ['get_order_status', 'get_delay_reason']);
  } finally {
    await stop();
  }
});

test('errors use one format', async () => {
  for (const [method, path, options] of [['GET', '/api/orders/x'], ['GET', '/nope'], ['POST', '/api/auth/login', { body: '{bad' }]]) {
    const { body } = await call(method, path, options);
    assert.ok(body.error.code && body.error.message);
  }
});
