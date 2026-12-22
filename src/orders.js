// Order creation and the order state machine.
import { createHash } from 'node:crypto';
import { pool, tx, newId } from './db.js';
import { ApiError, conflict, forbidden, notFound } from './errors.js';
import { orderChanged, etaFor } from './tracking.js';
import { enqueue } from './dispatch.js';

// target status -> which roles may move an order there, and from where
export const TRANSITIONS = {
  ACCEPTED:  { restaurant: ['PLACED'], admin: ['PLACED'] },
  READY:     { restaurant: ['ACCEPTED'], admin: ['ACCEPTED'] },
  PICKED_UP: { rider: ['READY'], admin: ['READY'] },
  DELIVERED: { rider: ['PICKED_UP'], admin: ['PICKED_UP'] },
  CANCELLED: { customer: ['PLACED'], restaurant: ['PLACED', 'ACCEPTED'], admin: ['PLACED', 'ACCEPTED', 'READY'] },
};

const SELECT = `
  SELECT o.*, (SELECT min(at) FROM order_events e WHERE e.order_id = o.id AND e.event = 'ACCEPTED') AS accepted_at
  FROM orders o WHERE o.id = $1`;

export async function loadOrder(id, db = pool) {
  const { rows } = await db.query(SELECT, [id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export function assertParty(order, user) {
  const isParty = user.role === 'admin' ||
    [order.customer_id, order.restaurant_id, order.rider_id].includes(user.id);
  if (!isParty) throw forbidden();
}

export async function toJson(row) {
  const events = await pool.query('SELECT event, at FROM order_events WHERE order_id = $1 ORDER BY id', [row.id]);
  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    paid: row.paid,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    items: row.items,
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    eta_seconds: await etaFor(row),
    created_at: row.created_at,
    timeline: events.rows,
  };
}

// The same Idempotency-Key from the same customer always returns the same order.
export async function createOrder(customerId, key, body) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return tx(async (db) => {
    const orderId = newId('ord');
    // A parallel request with the same key waits here until the first one commits.
    const claim = await db.query(
      `INSERT INTO idempotency_keys VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [customerId, key, hash, orderId]);
    if (!claim.rowCount) {
      const { rows } = await db.query(
        'SELECT * FROM idempotency_keys WHERE customer_id = $1 AND key = $2', [customerId, key]);
      if (rows[0].request_hash !== hash) {
        throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was already used with a different body');
      }
      return { created: false, order: await loadOrder(rows[0].order_id, db) };
    }

    const restaurant = (await db.query(
      `SELECT * FROM users WHERE id = $1 AND role = 'restaurant'`, [body.restaurant_id])).rows[0];
    if (!restaurant) throw notFound('Restaurant');
    const customer = (await db.query('SELECT * FROM users WHERE id = $1', [customerId])).rows[0];
    if (!customer) throw notFound('Customer');

    const pickup = { lat: restaurant.lat, lng: restaurant.lng };
    const drop = body.drop ??
      (customer.lat != null ? { lat: customer.lat, lng: customer.lng } : pickup);
    const total = body.items.reduce((sum, item) => sum + item.price * item.qty, 0);

    await db.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, status, total, items, pickup_lat, pickup_lng, drop_lat, drop_lng)
       VALUES ($1,$2,$3,'PLACED',$4,$5,$6,$7,$8,$9)`,
      [orderId, customerId, restaurant.id, total.toFixed(2), JSON.stringify(body.items),
        pickup.lat, pickup.lng, drop.lat, drop.lng]);
    await db.query(`INSERT INTO order_events (order_id, event) VALUES ($1,'PLACED')`, [orderId]);
    return { created: true, order: await loadOrder(orderId, db) };
  });
}

export async function changeStatus(orderId, target, user) {
  const updated = await tx(async (db) => {
    // Lock the order so two requests cannot change it at the same time.
    const locked = await db.query('SELECT * FROM orders WHERE id = $1 FOR NO KEY UPDATE', [orderId]);
    const order = locked.rows[0];
    if (!order) throw notFound('Order');
    assertParty(order, user);

    const allowed = TRANSITIONS[target];
    if (!Object.values(allowed).some((from) => from.includes(order.status))) {
      throw conflict('ILLEGAL_TRANSITION', `Cannot go from ${order.status} to ${target}`);
    }
    if (!allowed[user.role]?.includes(order.status)) throw forbidden();
    if (target === 'ACCEPTED' && !order.paid) {
      throw conflict('PAYMENT_REQUIRED', 'Order cannot be accepted before payment succeeds');
    }
    if (target === 'PICKED_UP' && !order.rider_id) {
      throw conflict('NO_RIDER', 'No rider is assigned to this order yet');
    }

    await db.query('UPDATE orders SET status = $2 WHERE id = $1', [orderId, target]);
    await db.query('INSERT INTO order_events (order_id, event) VALUES ($1,$2)', [orderId, target]);

    if (target === 'DELIVERED' || target === 'CANCELLED') {
      // Free the rider's slot and withdraw any offer still waiting.
      if (order.rider_id) {
        await db.query('UPDATE users SET active_orders = active_orders - 1 WHERE id = $1', [order.rider_id]);
      }
      await db.query(`UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    }
    return loadOrder(orderId, db);
  });

  await orderChanged(updated);
  if (target === 'READY') await enqueue(orderId); // the worker dispatches, not this request
  return updated;
}
